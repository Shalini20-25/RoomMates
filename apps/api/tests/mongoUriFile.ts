import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const MONGO_URI_FILE = join(tmpdir(), 'roommates-jest-mongo-uri.txt');
