import { defineRailway, project, service, volume } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "jin10-terminal";
export default defineRailway(() => {
  // Existing volume holding the app data. Keep it declared: removing it from
  // this file and applying would delete the data.
  const jin10TerminalVolume = volume("jin10-terminal-volume", { alerts: { usage: { "100": {}, "80": {}, "95": {} } }, allowOnlineResize: true, region: "us-east4-eqdc4a", sizeMB: 50000 });
  const jin10Terminal = service("jin10-terminal", {
    build: { buildEnvironment: "V3", builder: "DOCKERFILE", dockerfilePath: "Dockerfile" },
    start: "npm start",
    healthcheck: "/api/health",
    healthcheckTimeout: 120,
    replicas: { "us-east4-eqdc4a": 1 },
    volumeMounts: { "/app/data": jin10TerminalVolume },
  });

  return project("金十实时财经终端", {
    variables: { managed: false },
    resources: [jin10Terminal, jin10TerminalVolume],
  });
});
