import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  generateEd25519Keypair,
  resolveSessionCookieSameSite,
  signDaemonEd25519Jwt,
} from "../src/auth";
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

  it("serves Worker-hosted /auth/device verification HTML, GitHub OAuth /auth/* redirect, CSRF-protected form approval, and cross-origin SameSite=None cookies", async () => {
    const repo = "meshhq/v2-device-html";
    const kp = await generateEd25519Keypair();

    // 1. POST /auth/device/code returns WORKER_ORIGIN /auth/device URIs (never DASHBOARD_ORIGIN)
    const codeRes = await SELF.fetch("http://localhost:8787/auth/device/code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        device_id: "DEV-HTML-01",
        pubkey_ed25519: kp.publicKeyBase64Url,
        repo,
        agent_runtime: "claude_code",
      }),
    });
    expect(codeRes.status).toBe(200);
    const codeBody = (await codeRes.json()) as {
      device_code: string;
      user_code: string;
      verification_uri: string;
      verification_uri_complete: string;
    };
    expect(codeBody.verification_uri).toBe("http://localhost:8787/auth/device");
    expect(codeBody.verification_uri_complete).toBe(
      `http://localhost:8787/auth/device?user_code=${encodeURIComponent(codeBody.user_code)}`
    );

    // 2. Unauthenticated GET /auth/device shows pending device details + GitHub login link
    const unauthPageRes = await SELF.fetch(codeBody.verification_uri_complete);
    expect(unauthPageRes.status).toBe(200);
    expect(unauthPageRes.headers.get("Content-Type")).toContain("text/html");
    expect(unauthPageRes.headers.get("X-Frame-Options")).toBe("DENY");
    const unauthHtml = await unauthPageRes.text();
    expect(unauthHtml).toContain(codeBody.user_code);
    expect(unauthHtml).toContain("DEV-HTML-01");
    expect(unauthHtml).toContain(repo);
    expect(unauthHtml).toContain("claude_code");
    expect(unauthHtml).toContain("Sign in with GitHub to Authorize");
    const expectedRedirectParam = encodeURIComponent(
      `/auth/device?user_code=${encodeURIComponent(codeBody.user_code)}`
    );
    expect(unauthHtml).toContain(`/auth/github/login?redirect=${expectedRedirectParam}`);

    // XSS escape check on untrusted user_code query param
    const xssRes = await SELF.fetch(
      "http://localhost:8787/auth/device?user_code=%3Cscript%3Ealert(1)%3C%2Fscript%3E"
    );
    expect(xssRes.status).toBe(200);
    const xssHtml = await xssRes.text();
    expect(xssHtml).not.toContain("<script>");
    expect(xssHtml).toContain("&lt;SCRIPT&gt;ALERT(1)&lt;/SCRIPT&gt;");

    // 3. OAuth login -> callback with /auth/device redirect returns 302 to WORKER_ORIGIN (not DASHBOARD_ORIGIN)
    const loginRes = await SELF.fetch(
      `http://localhost:8787/auth/github/login?redirect=${expectedRedirectParam}`,
      { redirect: "manual" }
    );
    expect(loginRes.status).toBe(302);
    const stateParam = new URL(loginRes.headers.get("Location")!).searchParams.get("state")!;
    const stateCookiePair = (loginRes.headers.get("Set-Cookie") ?? "").split(";")[0]!;

    const origFetch = globalThis.fetch.bind(globalThis);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "gho_device_flow" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/user") {
        return new Response(
          JSON.stringify({ id: 902, login: "raghav", name: "Raghav", avatar_url: "" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return origFetch(input, init);
    });

    const cbRes = await SELF.fetch(
      `http://localhost:8787/auth/github/callback?code=devcode&state=${encodeURIComponent(stateParam)}`,
      {
        redirect: "manual",
        headers: { Cookie: stateCookiePair, Accept: "text/html" },
      }
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("Location")).toBe(
      `http://localhost:8787/auth/device?user_code=${encodeURIComponent(codeBody.user_code)}`
    );
    const setCookieHeader = cbRes.headers.get("Set-Cookie") ?? "";
    expect(setCookieHeader).toContain("SameSite=Lax");
    const sessionPair = setCookieHeader
      .split(",")
      .map((s) => s.trim())
      .find((s) => s.startsWith("meshhq_session="))!
      .split(";")[0]!;

    // Non-/auth/* OAuth callback redirect still targets DASHBOARD_ORIGIN
    const dashLoginRes = await SELF.fetch(
      "http://localhost:8787/auth/github/login?redirect=%2Fboard",
      { redirect: "manual" }
    );
    const dashState = new URL(dashLoginRes.headers.get("Location")!).searchParams.get("state")!;
    const dashStateCookie = (dashLoginRes.headers.get("Set-Cookie") ?? "").split(";")[0]!;
    const dashCbRes = await SELF.fetch(
      `http://localhost:8787/auth/github/callback?code=dashcode&state=${encodeURIComponent(dashState)}`,
      { redirect: "manual", headers: { Cookie: dashStateCookie, Accept: "text/html" } }
    );
    expect(dashCbRes.status).toBe(302);
    expect(dashCbRes.headers.get("Location")).toBe("http://localhost:5173/board");

    // 4. Authenticated GET /auth/device renders signed-in handle + Approve/Deny form
    const authPageRes = await SELF.fetch(codeBody.verification_uri_complete, {
      headers: { Cookie: sessionPair },
    });
    expect(authPageRes.status).toBe(200);
    const authHtml = await authPageRes.text();
    expect(authHtml).toContain("@raghav");
    expect(authHtml).toContain('action="/auth/device/approve"');
    expect(authHtml).toContain("Approve Device");
    expect(authHtml).toContain("Deny");

    // 5. Cross-origin CSRF form POST to /auth/device/approve is rejected (403)
    const csrfRes = await SELF.fetch("http://localhost:8787/auth/device/approve", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: sessionPair,
        Origin: "https://evil.example",
      },
      body: new URLSearchParams({ user_code: codeBody.user_code, approve: "true" }).toString(),
    });
    expect(csrfRes.status).toBe(403);
    expect(csrfRes.headers.get("Content-Type")).toContain("text/html");

    // 6. Same-origin HTML form POST approves device and poll returns 200 approved
    const approveFormRes = await SELF.fetch("http://localhost:8787/auth/device/approve", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: sessionPair,
        Origin: "http://localhost:8787",
      },
      body: new URLSearchParams({ user_code: codeBody.user_code, approve: "true" }).toString(),
    });
    expect(approveFormRes.status).toBe(200);
    expect(approveFormRes.headers.get("Content-Type")).toContain("text/html");
    const approveHtml = await approveFormRes.text();
    expect(approveHtml).toContain("Device Authorized");
    expect(approveHtml).toContain("mesh-daemon login");

    const pollRes = await SELF.fetch("http://localhost:8787/auth/device/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_code: codeBody.device_code }),
    });
    expect(pollRes.status).toBe(200);
    expect(await pollRes.json()).toMatchObject({
      status: "approved",
      device_id: "DEV-HTML-01",
      repo,
      user_login: "raghav",
      pubkey_registered: true,
    });

    // 7. Deny form POST denies device and poll returns 403 access_denied
    const kp2 = await generateEd25519Keypair();
    const code2Res = await SELF.fetch("http://localhost:8787/auth/device/code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        device_id: "DEV-HTML-02",
        pubkey_ed25519: kp2.publicKeyBase64Url,
        repo,
        agent_runtime: "codex",
      }),
    });
    const code2Body = (await code2Res.json()) as { device_code: string; user_code: string };
    const denyFormRes = await SELF.fetch("http://localhost:8787/auth/device/approve", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: sessionPair,
        Origin: "http://localhost:8787",
      },
      body: new URLSearchParams({ user_code: code2Body.user_code, approve: "false" }).toString(),
    });
    expect(denyFormRes.status).toBe(200);
    expect(await denyFormRes.text()).toContain("Device Denied");

    const poll2Res = await SELF.fetch("http://localhost:8787/auth/device/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_code: code2Body.device_code }),
    });
    expect(poll2Res.status).toBe(403);

    // 8. Missing GITHUB_OAUTH_CLIENT_ID renders setup instructions on /auth/device
    const envMut = env as unknown as Record<string, string | undefined>;
    const savedClientId = envMut.GITHUB_OAUTH_CLIENT_ID;
    try {
      envMut.GITHUB_OAUTH_CLIENT_ID = "";
      const setupRes = await SELF.fetch("http://localhost:8787/auth/device?user_code=TEST-CODE");
      expect(setupRes.status).toBe(200);
      const setupHtml = await setupRes.text();
      expect(setupHtml).toContain("GITHUB_OAUTH_CLIENT_ID");
      expect(setupHtml).toContain("GITHUB_OAUTH_CLIENT_SECRET");
      expect(setupHtml).toContain("http://localhost:8787/auth/github/callback");
    } finally {
      envMut.GITHUB_OAUTH_CLIENT_ID = savedClientId;
    }

    // 9. Cross-origin HTTPS SameSite=None policy for Pages <-> Workers
    expect(
      resolveSessionCookieSameSite(
        {
          DASHBOARD_ORIGIN: "https://meshhq-dashboard.pages.dev",
          WORKER_ORIGIN: "https://meshhq-edge.tekton007.workers.dev",
        },
        "https://meshhq-edge.tekton007.workers.dev/auth/github/callback",
        true
      )
    ).toBe("None");
    expect(
      resolveSessionCookieSameSite(
        {
          DASHBOARD_ORIGIN: "https://meshhq.example.com",
          WORKER_ORIGIN: "https://meshhq.example.com",
        },
        "https://meshhq.example.com/auth/github/callback",
        true
      )
    ).toBe("Lax");
    expect(
      resolveSessionCookieSameSite(
        {
          DASHBOARD_ORIGIN: "http://localhost:5173",
          WORKER_ORIGIN: "http://localhost:8787",
        },
        "http://localhost:8787/auth/github/callback",
        false
      )
    ).toBe("Lax");
  });
});
