import type { FileHandle } from 'node:fs/promises';
import { json, type Row } from './boundary';

const lineLimit = 1024 * 1024;
export interface RecordLine { record: Row; offset: number }

export class JsonLines {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private skipping: boolean;
  offset: number;

  constructor(offset = 0, skipFirstLine = false) {
    this.offset = offset;
    this.skipping = skipFirstLine;
  }

  push(bytes: Buffer): RecordLine[] {
    const result: RecordLine[] = [];
    for (let start = 0; start < bytes.length;) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline;
      const part = bytes.subarray(start, end);
      if (!this.skipping && this.pendingBytes + part.length <= lineLimit) {
        if (part.length) this.pending.push(part);
        this.pendingBytes += part.length;
      } else {
        this.pending = [];
        this.pendingBytes = 0;
        this.skipping = true;
      }
      if (newline >= 0) {
        if (!this.skipping && this.pendingBytes) {
          const source = this.pending.length === 1 ? this.pending[0] : Buffer.concat(this.pending, this.pendingBytes);
          const record = json(source?.toString('utf8').replace(/^\uFEFF/, ''));
          if (Object.keys(record).length) result.push({ record, offset: this.offset + newline });
        }
        this.pending = [];
        this.pendingBytes = 0;
        this.skipping = false;
      }
      start = end + 1;
    }
    this.offset += bytes.length;
    return result;
  }
}

export async function readBytes(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}
