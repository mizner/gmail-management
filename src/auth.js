import { google } from "googleapis";
import { createServer } from "http";
import { readFile, writeFile } from "fs/promises";
import { existsSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import open from "open";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = join(__dirname, "..");

const CREDENTIALS_PATH = join(ROOT, "credentials.json");
const TOKEN_PATH = join(ROOT, "token.json");
const SCOPES = ["https://www.googleapis.com/auth/gmail.modify"];
const OAUTH_PORT = 3000;

async function loadCredentials() {
  const raw = await readFile(CREDENTIALS_PATH, "utf-8");
  const { installed } = JSON.parse(raw);
  return installed;
}

function getNewToken(oauth2Client) {
  return new Promise((resolve, reject) => {
    const authUrl = oauth2Client.generateAuthUrl({
      access_type: "offline",
      scope: SCOPES,
      prompt: "consent",
    });

    const server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url, `http://localhost:${OAUTH_PORT}`);
        const code = url.searchParams.get("code");

        if (!code) {
          res.writeHead(400, { "Content-Type": "text/html" });
          res.end("<h1>Error: No authorization code received.</h1>");
          return;
        }

        const { tokens } = await oauth2Client.getToken(code);
        oauth2Client.setCredentials(tokens);
        await writeFile(TOKEN_PATH, JSON.stringify(tokens, null, 2));

        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          "<h1>Authentication successful!</h1><p>You can close this tab and return to the terminal.</p>"
        );

        server.close();
        resolve(oauth2Client);
      } catch (err) {
        res.writeHead(500, { "Content-Type": "text/html" });
        res.end(`<h1>Authentication failed</h1><p>${err.message}</p>`);
        server.close();
        reject(err);
      }
    });

    server.listen(OAUTH_PORT, () => {
      console.log("\n  Opening browser for Google authentication...");
      console.log("  Please grant Gmail permissions.\n");
      open(authUrl);
    });
  });
}

export async function authorize() {
  const creds = await loadCredentials();
  const oauth2Client = new google.auth.OAuth2(
    creds.client_id,
    creds.client_secret,
    `http://localhost:${OAUTH_PORT}`
  );

  if (existsSync(TOKEN_PATH)) {
    const token = JSON.parse(await readFile(TOKEN_PATH, "utf-8"));
    oauth2Client.setCredentials(token);

    if (token.expiry_date && token.expiry_date < Date.now()) {
      console.log("  Token expired, refreshing...");
      try {
        const { credentials } = await oauth2Client.refreshAccessToken();
        oauth2Client.setCredentials(credentials);
        await writeFile(TOKEN_PATH, JSON.stringify(credentials, null, 2));
        console.log("  Token refreshed.");
      } catch {
        console.log("  Refresh failed, re-authenticating...");
        return await getNewToken(oauth2Client);
      }
    }

    return oauth2Client;
  }

  return await getNewToken(oauth2Client);
}

export function getGmail(auth) {
  return google.gmail({ version: "v1", auth });
}
