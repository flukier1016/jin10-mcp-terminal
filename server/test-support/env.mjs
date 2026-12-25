// 必须是测试文件的第一个 import。
// 测试不受本机 .env 影响：先把会改变行为的变量固定下来（空串等于用默认值），dotenv 不会覆盖已存在的变量。
// 上游地址指向本机的废弃端口，万一有测试漏打桩，也只会连接失败，绝不会碰到真实接口。
Object.assign(process.env, {
  JIN10_MCP_URL: 'http://127.0.0.1:9/mcp',
  WISBURG_MCP_URL: 'http://127.0.0.1:9/mcp',
  JIN10_TOKEN: 'test-token',
  WISBURG_TOKEN: '',
});
for (const name of [
  'DEMO_MODE', 'WISBURG_LIVE_ENABLED', 'WISBURG_MATRIX_AUTO_SYNC', 'MATRIX_READ_ONLY', 'MATRIX_PUBLIC_CONTENT',
  'MATRIX_ADMIN_TOKEN', 'MATRIX_DB_PATH', 'STATE_DIR', 'CORS_ORIGIN', 'HOST', 'PORT', 'NODE_ENV', 'DAILY_TOOL_LIMIT',
  'QUOTA_RESERVE_RATIO', 'QUOTA_ON_DEMAND_RATIO', 'SUSTAIN_HOURS', 'POLL_WHEN_IDLE', 'ALWAYS_ON_UNIVERSE',
  'FOCUS_BOOST', 'DEFAULT_WATCHLIST',
]) {
  process.env[name] ??= '';
}
