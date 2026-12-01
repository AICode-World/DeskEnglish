/**
 * 数据库种子脚本（可选）：初始化演示数据
 * 注意：真实词库是打包在客户端的 SQLite，服务端不存词库
 */
import 'dotenv/config';
import { db, client } from './index';

async function seed() {
  console.log('[seed] 服务端无需种子数据，词库在客户端内置');
  await client.end();
}

seed().catch((err) => {
  console.error(err);
  process.exit(1);
});
