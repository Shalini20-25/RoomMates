import mongoose from 'mongoose';
import { env, isProd } from './env';

export async function connectDb(): Promise<void> {
  mongoose.set('strictQuery', true);
  // Build indexes automatically in dev; in prod run `syncIndexes` as a deploy step.
  mongoose.set('autoIndex', !isProd);
  await mongoose.connect(env.MONGO_URI, { maxPoolSize: 20 });
}

export async function disconnectDb(): Promise<void> {
  await mongoose.disconnect();
}
