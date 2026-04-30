// CLI shim: keeps `node scout.js` working by driving the new automation module
// with readline-based prompts. The real logic now lives in automation/scout.js.

require("dotenv").config();
const path = require("path");
const readline = require("readline");
const { runScout, DEFAULT_CONFIG } = require("./automation/scout");

function readlineAsk(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

(async () => {
  await runScout({
    config: {
      ...DEFAULT_CONFIG,
      resumePath: path.join(__dirname, "2026 Resume 2-13-2026 .pdf"),
      userDataDir: path.join(__dirname, "automation-profile"),
      notionKey: process.env.NOTION_KEY,
      notionDatabaseId: process.env.NOTION_DATABASE_ID,
      twoCaptchaApiKey: process.env.TWOCAPTCHA_KEY || null,
    },
    onPrompt: (question) => readlineAsk(question),
    onLog: (level, msg) => (level === "error" ? console.error(msg) : console.log(msg)),
  }).catch((err) => {
    console.error("Scout run failed:", err);
    process.exit(1);
  });
})();
