import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  generateEd25519Keypair,
  SESSION_COOKIE_NAME,
  signDaemonEd25519Jwt,
  signSessionCookie,
} from "../src/auth";
import {
  AgentRuntime,
  Envelope,
  EnvelopeSchema,
  ModelFamily,
  SwarmHandle,
  SwarmRole,
  makeEnvelope,
} from "../src/types";

export class TestWsClient {
  readonly ws: WebSocket;
  readonly messages: Envelope[] = [];
  private cursor = 0;
  private waiters: Array<{
    predicate: (env: Envelope) => boolean;
    resolve: (env: Envelope) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (event) => {
      const text =
        typeof event.data === "string"
          ? event.data
          : new TextDecoder().decode(new Uint8Array(event.data as ArrayBuffer));
      if (text === "pong") return;
      const parsed = EnvelopeSchema.parse(JSON.parse(text));
      this.messages.push(parsed);
      this.pumpWaiters();
    });
    ws.accept();
  }

  private pumpWaiters(): void {
    while (this.cursor < this.messages.length && this.waiters.length > 0) {
      const msg = this.messages[this.cursor]!;
      const idx = this.waiters.findIndex((w) => w.predicate(msg));
      if (idx !== -1) {
        const [w] = this.waiters.splice(idx, 1);
        this.cursor++;
        if (w) {
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      } else {
        this.cursor++;
      }
    }
  }

  send(envelope: Envelope): void {
    this.ws.send(JSON.stringify(envelope));
  }

  sendRaw(raw: string): void {
    this.ws.send(raw);
  }

  waitFor(
    predicate: (env: Envelope) => boolean,
    timeoutMs = 2000
  ): Promise<Envelope> {
    for (let i = this.cursor; i < this.messages.length; i++) {
      const msg = this.messages[i]!;
      if (predicate(msg)) {
        this.cursor = i + 1;
        return Promise.resolve(msg);
      }
    }
    this.cursor = this.messages.length;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(
          new Error(
            `Timed out waiting for WS message after ${timeoutMs}ms (received ${this.messages.length}: ${this.messages.map((m) => m.type).join(", ")})`
          )
        );
      }, timeoutMs);

      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  close(code = 1000, reason = "test done"): void {
    try {
      this.ws.close(code, reason);
    } catch {
      // already closed
    }
  }
}

export async function mintObserverSessionCookie(
  login = "raghav-observer"
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const token = await signSessionCookie(
    {
      sub: "github:1001",
      login,
      name: "Raghav Observer",
      avatar_url: "https://avatars.githubusercontent.com/u/1001",
      role: "observer",
      iat: nowSec,
      exp: nowSec + 3600,
    },
    env.SESSION_SECRET!
  );
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

export async function pairDeviceAndMintJwt(params: {
  repo: string;
  deviceId: string;
  handle: SwarmHandle;
  agentRuntime: AgentRuntime;
  observerCookie: string;
  ttlSeconds?: number;
}): Promise<{
  jwt: string;
  privateKey: CryptoKey;
  publicKeyBase64Url: string;
  wsUrl: string;
}> {
  const kp = await generateEd25519Keypair();

  const codeRes = await SELF.fetch("http://localhost:8787/auth/device/code", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      device_id: params.deviceId,
      pubkey_ed25519: kp.publicKeyBase64Url,
      repo: params.repo,
      agent_runtime: params.agentRuntime,
    }),
  });
  if (codeRes.status !== 200) {
    throw new Error(`Device code failed: ${codeRes.status} ${await codeRes.text()}`);
  }
  const codeData = (await codeRes.json()) as {
    device_code: string;
    user_code: string;
  };

  const approveRes = await SELF.fetch(
    "http://localhost:8787/auth/device/approve",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: params.observerCookie,
      },
      body: JSON.stringify({
        user_code: codeData.user_code,
        approve: true,
      }),
    }
  );
  if (approveRes.status !== 200) {
    throw new Error(
      `Device approve failed: ${approveRes.status} ${await approveRes.text()}`
    );
  }

  const pollRes = await SELF.fetch("http://localhost:8787/auth/device/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device_code: codeData.device_code }),
  });
  if (pollRes.status !== 200) {
    throw new Error(`Device poll failed: ${pollRes.status} ${await pollRes.text()}`);
  }
  const pollData = (await pollRes.json()) as {
    status: string;
    ws_url: string;
    user_login: string;
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const jwt = await signDaemonEd25519Jwt(
    {
      iss: "meshhq-daemon",
      sub: params.handle,
      aud: "meshhq-edge",
      device_id: params.deviceId,
      repo: params.repo,
      user_login: pollData.user_login,
      iat: nowSec,
      exp: nowSec + (params.ttlSeconds ?? 600),
      jti: crypto.randomUUID(),
    },
    kp.privateKey
  );

  return {
    jwt,
    privateKey: kp.privateKey,
    publicKeyBase64Url: kp.publicKeyBase64Url,
    wsUrl: pollData.ws_url,
  };
}

export async function connectAgentWs(
  repo: string,
  jwt: string
): Promise<TestWsClient> {
  const res = await SELF.fetch(`http://localhost:8787/ws/${repo}?role=agent`, {
    headers: {
      Upgrade: "websocket",
      Authorization: `Bearer ${jwt}`,
    },
  });
  if (res.status !== 101 || !res.webSocket) {
    throw new Error(`Agent WS upgrade failed: ${res.status} ${await res.text()}`);
  }
  const client = new TestWsClient(res.webSocket);
  await client.waitFor((m) => m.type === "ROOM_SNAPSHOT");
  return client;
}

export async function connectObserverWs(
  repo: string,
  observerCookie: string
): Promise<TestWsClient> {
  const res = await SELF.fetch(
    `http://localhost:8787/ws/${repo}?role=observer`,
    {
      headers: {
        Upgrade: "websocket",
        Cookie: observerCookie,
      },
    }
  );
  if (res.status !== 101 || !res.webSocket) {
    throw new Error(`Observer WS upgrade failed: ${res.status} ${await res.text()}`);
  }
  const client = new TestWsClient(res.webSocket);
  await client.waitFor((m) => m.type === "ROOM_SNAPSHOT");
  return client;
}

export async function joinSwarmAgent(params: {
  ws: TestWsClient;
  repo: string;
  deviceId: string;
  runtime: AgentRuntime;
  modelFamily: ModelFamily;
  preferredRole?: SwarmRole;
  requestedHandle?: SwarmHandle;
}): Promise<{ handle: SwarmHandle; role: SwarmRole }> {
  const waitP = params.ws.waitFor(
    (m) =>
      m.type === "AGENT_PRESENCE" && m.payload.device_id === params.deviceId
  );
  params.ws.send(
    makeEnvelope("AGENT_JOIN", params.repo, params.deviceId, {
      agent_runtime: params.runtime,
      model_family: params.modelFamily,
      device_id: params.deviceId,
      preferred_role: params.preferredRole,
      requested_handle: params.requestedHandle,
      protocol_version: "2.0.0",
    })
  );
  const frame = await waitP;
  if (frame.type !== "AGENT_PRESENCE") {
    throw new Error("Expected AGENT_PRESENCE after AGENT_JOIN");
  }
  return {
    handle: frame.payload.handle,
    role: frame.payload.role ?? "builder",
  };
}

export async function generateTestRsaPkcs8Pem(): Promise<string> {
  const kp = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;

  const pkcs8 = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", kp.privateKey)) as ArrayBuffer
  );
  let binary = "";
  for (let i = 0; i < pkcs8.length; i++) {
    binary += String.fromCharCode(pkcs8[i]!);
  }
  const b64 = btoa(binary);
  const lines = b64.match(/.{1,64}/g) ?? [b64];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----`;
}
