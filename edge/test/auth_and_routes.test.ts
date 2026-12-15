import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateEd25519Keypair, signDaemonEd25519Jwt } from "../src/auth";
import {
  generateTestRsaPkcs8Pem,
  mintObserverSessionCookie,
  pairDeviceAndMintJwt,
} from "./helpers";

describe("V2 Auth Flows, Ed25519 JWT Enforcement, Device Pairing & Installation Token Route", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("issues strictly read-only role='observer' session cookie on GitHub OAuth callback", async () => {
    const loginRes = await SELF.fetch("http://localhost:8787/auth/github/login", {
      redirect: "manual",
    });
    expect(loginRes.status).toBe(302);
    const stateParam = new URL(loginRes.headers.get("Location")!).searchParams.get("state")!;
    const stateCookiePair = (loginRes.headers.get("Set-Cookie") ?? "").split(";")[0]!;

    const origFetch = globalThis.fetch.bind(globalThis);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "gho_v2_test" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/user") {
        return new Response(
          JSON.stringify({ id: 901, login: "raghav", name: "Raghav", avatar_url: "" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return origFetch(input, init);
    });

    const cbRes = await SELF.fetch(
      `http://localhost:8787/auth/github/callback?code=ok&state=${encodeURIComponent(stateParam)}`,
      { headers: { Cookie: stateCookiePair, Accept: "application/json" } }
    );
    expect(cbRes.status).toBe(200);
    expect(((await cbRes.json()) as { user: { role: string } }).user.role).toBe("observer");

    const sessionPair = (cbRes.headers.get("Set-Cookie") ?? "")
      .split(",")
      .map((s) => s.trim())
      .find((s) => s.startsWith("meshhq_session="))!
      .split(";")[0]!;

    const meRes = await SELF.fetch("http://localhost:8787/auth/me", {
      headers: { Cookie: sessionPair },
    });
    expect(meRes.status).toBe(200);
    expect((await meRes.json()) as { user: { role: string } }).toMatchObject({
      authenticated: true,
      user: { login: "raghav", role: "observer" },
    });

    const logoutRes = await SELF.fetch("http://localhost:8787/auth/logout", {
      method: "POST",
      headers: { Cookie: sessionPair },
    });
    expect(logoutRes.status).toBe(200);
  });

  it("enforces Ed25519 <=900s JWT invariant and mints 15-min installation token autonomously", async () => {
    const repo = "meshhq/v2-auth-token";
    const obsCookie = await mintObserverSessionCookie("obs-tok");

    const paired = await pairDeviceAndMintJwt({
      repo,
      deviceId: "DEV-AUTH-1",
      handle: "@builder-a",
      agentRuntime: "claude_code",
      observerCookie: obsCookie,
    });

    // Reject >900s JWT
    const nowSec = Math.floor(Date.now() / 1000);
    const badTtlJwt = await signDaemonEd25519Jwt(
      {
        iss: "meshhq-daemon",
        sub: "@builder-a",
        aud: "meshhq-edge",
        device_id: "DEV-AUTH-1",
        repo,
        user_login: "obs-tok",
        iat: nowSec,
        exp: nowSec + 901,
        jti: crypto.randomUUID(),
      },
      paired.privateKey
    );
    const badRes = await SELF.fetch(`http://localhost:8787/api/repos/${repo}/state`, {
      headers: { Authorization: `Bearer ${badTtlJwt}` },
    });
    expect(badRes.status).toBe(401);

    // Reject forged signature
    const rogue = await generateEd25519Keypair();
    const forgedJwt = await signDaemonEd25519Jwt(
      {
        iss: "meshhq-daemon",
        sub: "@builder-a",
        aud: "meshhq-edge",
        device_id: "DEV-AUTH-1",
        repo,
        user_login: "obs-tok",
        iat: nowSec,
        exp: nowSec + 300,
        jti: crypto.randomUUID(),
      },
      rogue.privateKey
    );
    expect(
      (
        await SELF.fetch(`http://localhost:8787/api/repos/${repo}/state`, {
          headers: { Authorization: `Bearer ${forgedJwt}` },
        })
      ).status
    ).toBe(401);

    // Mint scoped installation token with valid Ed25519 JWT
    (env as unknown as Record<string, string>).GITHUB_APP_PRIVATE_KEY =
      await generateTestRsaPkcs8Pem();
    const origFetch = globalThis.fetch.bind(globalThis);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `https://api.github.com/repos/${repo}/installation`) {
        return new Response(JSON.stringify({ id: 4242 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/app/installations/4242/access_tokens") {
        return new Response(
          JSON.stringify({
            token: "ghs_v2_scoped_15m",
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          }),
          { status: 201, headers: { "Content-Type": "application/json" } }
        );
      }
      return origFetch(input, init);
    });

    const tokRes = await SELF.fetch("http://localhost:8787/api/github/installation-token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${paired.jwt}`,
      },
      body: JSON.stringify({
        repo,
        action: "push_branch",
        branch: "agent/builder-a/T-1",
        touched_files: ["edge/src/room_do.ts"],
      }),
    });
    expect(tokRes.status).toBe(200);
    const minted = (await tokRes.json()) as { token: string };
    expect(minted.token).toBe("ghs_v2_scoped_15m");

    // Observer browser cookie CANNOT mint installation tokens
    const obsTokRes = await SELF.fetch("http://localhost:8787/api/github/installation-token", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: obsCookie },
      body: JSON.stringify({
        repo,
        action: "push_branch",
        branch: "agent/builder-a/T-1",
      }),
    });
    expect(obsTokRes.status).toBe(403);
    expect(((await obsTokRes.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN_READ_ONLY"
    );
  });
});
