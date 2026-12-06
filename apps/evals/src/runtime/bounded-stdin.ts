/** Reads all of stdin as UTF-8 text and fails with `message` once it exceeds `limit` bytes. */
export const readBoundedStdin = async (limit: number, message: string): Promise<string> => {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const part of process.stdin) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(String(part));
    bytes += chunk.byteLength;
    if (bytes > limit) {
      throw new Error(message);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
};
