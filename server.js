// Backend for the Monday Email Editor.
// Holds the Monday API token server-side and exposes only the two operations
// the frontend needs (list emails, save an email). Deployed on monday code,
// called externally from GitHub Pages (or served alongside index.html).

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

// ---------- config ----------

// On monday code, secrets set with `mapps code:secret` are mounted as a file
// and read through the SDK; env vars set with `mapps code:env` land in
// process.env. Locally, values come from process.env (e.g. a .env file).
let secretsManager = null;
try {
  if (process.env.SECRET_NAME) {
    const { SecretsManager } = require("@mondaycom/apps-sdk");
    secretsManager = new SecretsManager();
  }
} catch (err) {
  console.warn("SecretsManager unavailable, using process.env only:", err.message);
}

function loadDotEnv() {
  const file = path.join(__dirname, ".env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}
loadDotEnv();

function getConfig(key, fallback) {
  const fromSecret = secretsManager?.get(key, { invalidate: true });
  if (fromSecret !== undefined && fromSecret !== null && fromSecret !== "") {
    return String(fromSecret);
  }
  const fromEnv = process.env[key];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  return fallback;
}

const MONDAY_API_URL = "https://api.monday.com/v2";
const MONDAY_API_VERSION = "2025-04";
const PORT = Number(process.env.PORT) || 8080;
const BOARD_ID = getConfig("BOARD_ID", "18412884526");
const GROUP_ID = getConfig("GROUP_ID", "topics");
// Comma-separated list of origins allowed to call the API from a browser,
// e.g. "https://youruser.github.io". "*" allows any origin.
// Read per request so changing the secret applies without a redeploy.
function getAllowedOrigins() {
  return getConfig("ALLOWED_ORIGINS", "*")
    .split(",")
    .map(s => s.trim().replace(/\/$/, ""))
    .filter(Boolean);
}
const MAX_BODY_BYTES = 200 * 1024;

function getToken() {
  // Read per request so a rotated secret is picked up without a redeploy.
  return getConfig("MONDAY_API_TOKEN");
}

// ---------- monday API ----------

async function callMonday(query, variables) {
  const token = getToken();
  if (!token) {
    const err = new Error("Server is missing MONDAY_API_TOKEN");
    err.status = 500;
    throw err;
  }

  const res = await fetch(MONDAY_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: token,
      "API-Version": MONDAY_API_VERSION
    },
    body: JSON.stringify({ query, variables })
  });

  let result;
  try {
    result = await res.json();
  } catch {
    result = {};
  }

  if (!res.ok || result.errors || result.error_message) {
    console.error("Monday API error:", res.status, JSON.stringify(result));
    const err = new Error(
      result.errors?.[0]?.message || result.error_message || "Monday API request failed"
    );
    err.status = 502;
    throw err;
  }

  return result.data;
}

async function fetchEmails() {
  const query = `
    query GetEmailItems($boardId: [ID!], $groupId: [String]) {
      boards(ids: $boardId) {
        groups(ids: $groupId) {
          id
          items_page(limit: 500) {
            items {
              id
              name
              updates {
                id
                text_body
              }
            }
          }
        }
      }
    }
  `;

  const data = await callMonday(query, { boardId: [BOARD_ID], groupId: [GROUP_ID] });
  const items = data.boards?.[0]?.groups?.[0]?.items_page?.items || [];

  // Only send the frontend what it uses: the first update of each item.
  return items.map(item => {
    const first = item.updates?.[0];
    return {
      id: item.id,
      name: item.name,
      update: first ? { id: first.id, text_body: first.text_body || "" } : null
    };
  });
}

async function saveEmail(itemId, body) {
  // Re-check on the server that the item lives in the configured board/group
  // and resolve its first update here, so this endpoint cannot be used to
  // edit arbitrary updates elsewhere in the account.
  const emails = await fetchEmails();
  const email = emails.find(e => String(e.id) === String(itemId));
  if (!email) {
    const err = new Error("Email type not found");
    err.status = 404;
    throw err;
  }
  if (!email.update) {
    const err = new Error("This email type has no update available to edit");
    err.status = 409;
    throw err;
  }

  const mutation = `
    mutation EditUpdate($updateId: ID!, $body: String!) {
      edit_update(id: $updateId, body: $body) {
        id
      }
    }
  `;
  await callMonday(mutation, { updateId: email.update.id, body });
  return { id: email.id, update: { id: email.update.id, text_body: body } };
}

// ---------- http ----------

function corsHeaders(req) {
  const origin = (req.headers.origin || "").replace(/\/$/, "");
  const ALLOWED_ORIGINS = getAllowedOrigins();
  if (ALLOWED_ORIGINS.includes("*")) {
    return { "Access-Control-Allow-Origin": "*" };
  }
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    return { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
  }
  return { Vary: "Origin" };
}

function send(req, res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...corsHeaders(req),
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const err = new Error("Request body too large");
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        const err = new Error("Invalid JSON");
        err.status = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

const INDEX_FILE = path.join(__dirname, "index.html");

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const { pathname } = url;

  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        ...corsHeaders(req),
        "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400"
      });
      return res.end();
    }

    if (req.method === "GET" && pathname === "/health") {
      return send(req, res, 200, { ok: true });
    }

    if (req.method === "GET" && pathname === "/api/emails") {
      return send(req, res, 200, { items: await fetchEmails() });
    }

    const saveMatch = pathname.match(/^\/api\/emails\/(\d+)$/);
    if (req.method === "PUT" && saveMatch) {
      const payload = await readJson(req);
      if (typeof payload.body !== "string") {
        return send(req, res, 400, { error: "Field 'body' (string) is required" });
      }
      return send(req, res, 200, await saveEmail(saveMatch[1], payload.body));
    }

    // Also serve the frontend, so the same deployment works standalone.
    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return fs.createReadStream(INDEX_FILE).pipe(res);
    }

    return send(req, res, 404, { error: "Not found" });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    return send(req, res, status, { error: status >= 500 && !err.status ? "Internal error" : err.message });
  }
});

server.listen(PORT, () => {
  console.log(`Email editor backend listening on port ${PORT}`);
  console.log(`Board ${BOARD_ID}, group ${GROUP_ID}, allowed origins: ${getAllowedOrigins().join(", ")}`);
  if (!getToken()) console.warn("WARNING: MONDAY_API_TOKEN is not set");
});
