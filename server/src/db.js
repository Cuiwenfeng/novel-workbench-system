import mongoose from 'mongoose';

export async function connectDB(uri) {
  mongoose.set('strictQuery', true);

  const opts = { serverSelectionTimeoutMS: 6000 };

  // 可选：通过 SOCKS5 代理连接 MongoDB Atlas（应对部分家庭/办公网络对 Atlas TLS 握手的干扰）
  const proxyHost = process.env.MONGO_PROXY_HOST;
  const proxyPort = process.env.MONGO_PROXY_PORT;
  if (proxyHost && proxyPort) {
    opts.proxyHost = proxyHost;
    opts.proxyPort = Number(proxyPort);
    if (process.env.MONGO_PROXY_USER) opts.proxyUsername = process.env.MONGO_PROXY_USER;
    if (process.env.MONGO_PROXY_PASS) opts.proxyPassword = process.env.MONGO_PROXY_PASS;
    console.log(`[db] 通过 SOCKS5 代理连接 MongoDB：${proxyHost}:${proxyPort}`);
  }

  await mongoose.connect(uri, opts);
  return mongoose.connection;
}

export async function disconnectDB() {
  await mongoose.disconnect();
}
