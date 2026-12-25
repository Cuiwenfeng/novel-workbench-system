import mongoose from 'mongoose';

export function isLocalMongoUri(uri) {
  return /^mongodb:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/|$|\?)/i.test(String(uri || '').trim());
}

export function buildMongoOptions(uri, baseOpts = {}) {
  const opts = { ...baseOpts };
  // 仅在连接远程数据库（如 MongoDB Atlas）时走 SOCKS5 代理，本地库直连
  const proxyHost = process.env.MONGO_PROXY_HOST;
  const proxyPort = process.env.MONGO_PROXY_PORT;
  if (!isLocalMongoUri(uri) && proxyHost && proxyPort) {
    opts.proxyHost = proxyHost;
    opts.proxyPort = Number(proxyPort);
    if (process.env.MONGO_PROXY_USER) opts.proxyUsername = process.env.MONGO_PROXY_USER;
    if (process.env.MONGO_PROXY_PASS) opts.proxyPassword = process.env.MONGO_PROXY_PASS;
  }
  return opts;
}

export async function connectDB(uri) {
  mongoose.set('strictQuery', true);

  const opts = buildMongoOptions(uri, { serverSelectionTimeoutMS: 6000 });
  if (opts.proxyHost && opts.proxyPort) {
    console.log(`[db] 通过 SOCKS5 代理连接 MongoDB：${opts.proxyHost}:${opts.proxyPort}`);
  }

  await mongoose.connect(uri, opts);
  return mongoose.connection;
}

export async function disconnectDB() {
  await mongoose.disconnect();
}
