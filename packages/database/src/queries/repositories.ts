import { getPool } from "../client";

export interface RepositoryRow {
    id: number;
    github_repo_id: string;
    slug: string;
    default_branch: string;
    created_at: Date;
}

export interface UpsertRepositoryInput {
    githubRepoId: string;
    slug: string;
    defaultBranch?: string;
}

export async function upsertRepository(input: UpsertRepositoryInput): Promise<RepositoryRow> {


    const sql = `
        INSERT INTO repositories (github_repo_id, slug, default_branch)
        VALUES ($1, $2, $3)
        ON CONFLICT (github_repo_id)
        DO UPDATE SET slug = EXCLUDED.slug
        RETURNING id, github_repo_id, slug, default_branch, created_at;
    `;
    const VALUES = [
        input.githubRepoId,
        input.slug,
        input.defaultBranch ?? "main",
    ];

    const { rows } = await getPool().query<RepositoryRow>(sql, VALUES);
    return rows[0];
}