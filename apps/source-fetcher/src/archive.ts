/** Fetch an opaque GitHub archive. Only the isolated extractor interprets its contents. */
export function parseRepoSlug(cloneUrl: string): { owner: string; repo: string } {
    const match = /[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(cloneUrl);
    if (!match || [match[1], match[2]].some(part => part === "." || part === "..")) {
        throw new Error("Invalid repository slug");
    }
    return { owner: match[1], repo: match[2] };
}

export const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;

export async function downloadArchive(cloneUrl: string, revision: string, signal: AbortSignal, token?: string): Promise<Buffer> {
    const { owner, repo } = parseRepoSlug(cloneUrl);
    if (!revision || revision === "." || revision === "..") throw new Error("Invalid revision");
    const url = `https://api.github.com/repos/${owner}/${repo}/tarball/${encodeURIComponent(revision)}`;
    for (let attempt = 1; ; attempt++) {
        const response = await fetch(url, { signal, headers: {
            "User-Agent": "ThirdEye-SourceFetcher",
            ...(token && { Authorization: `Bearer ${token}` }),
        } });
        if (!response.ok || !response.body) {
            await response.body?.cancel();
            if (response.status >= 500 && attempt < 3) {
                await new Promise(resolve => setTimeout(resolve, 500 * attempt));
                continue;
            }
            throw new Error(`Source fetch returned HTTP ${response.status}`);
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            bytes += chunk.byteLength;
            if (bytes > MAX_ARCHIVE_BYTES) throw new Error("Repository archive exceeds 32 MiB");
            chunks.push(Buffer.from(chunk));
        }
        return Buffer.concat(chunks, bytes);
    }
}
