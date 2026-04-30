// electron-forge configuration. `npm run make` produces a Windows installer
// (Squirrel.Windows) plus a portable .exe. Replace assets/icon.ico with a real
// 256x256 ICO before shipping — the placeholder path is wired up below.

const path = require("path");

module.exports = {
  packagerConfig: {
    name: "JobAutomation",
    executableName: "JobAutomation",
    icon: path.join(__dirname, "assets", "icon"), // .ico extension added by Forge
    asar: true,
    // Keep the resume / profile dirs out of the bundle — they belong to the
    // user, not the app.
    ignore: [
      /^\/automation-profile($|\/)/,
      /^\/.*\.txt$/,
      /^\/.*\.pdf$/,
      /^\/\.git($|\/)/,
      /^\/\.claude($|\/)/,
      /^\/\.env$/,
    ],
  },
  rebuildConfig: {},
  makers: [
    {
      name: "@electron-forge/maker-squirrel",
      config: {
        name: "JobAutomation",
        setupIcon: path.join(__dirname, "assets", "icon.ico"),
      },
    },
    {
      name: "@electron-forge/maker-zip",
      platforms: ["win32"],
    },
  ],
  plugins: [
    {
      name: "@electron-forge/plugin-auto-unpack-natives",
      config: {},
    },
  ],
};
