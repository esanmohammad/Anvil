/**
 * The process's GitHub credentials and client, built from the environment on
 * first use: list_commits and the ref cache share them, so one token cache,
 * one rate-limit budget and one page cache serve both.
 */

import { GitHubClient } from './client.js';
import { credentialsFromEnv, type GitHubCredentials } from './credentials.js';

let creds: GitHubCredentials | null = null;
let shared: GitHubClient | null = null;

export function githubCredentials(): GitHubCredentials {
  return (creds ??= credentialsFromEnv());
}

export function githubClient(): GitHubClient {
  return (shared ??= new GitHubClient(githubCredentials()));
}

/** Tests: replace the client (null: build from the environment again). */
export function setGitHubClient(client: GitHubClient | null): void {
  shared = client;
}
