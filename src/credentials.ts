import * as core from "@actions/core";
import type { AwsCredentialIdentityProvider } from "@aws-sdk/types";

/**
 * Credential resolution for BuildPulse artifact storage.
 *
 * Same contract as buildpulse/cache v7, for the same reasons: credentials come
 * only from sources that are explicitly ours, never from the job's ambient
 * AWS_* environment. A workflow that configures AWS for its own work must not
 * have those keys used against our bucket, and a job that changes HOME must not
 * lose ours. So the SDK default chain is never used; every branch builds a
 * specific provider, and the credentials file is read by absolute path.
 *
 * Order, most specific first. The first configured source wins outright; a
 * configured source that then fails is an error, never a reason to try the
 * next one.
 *
 * Phase 2 (not built): on GitHub-hosted runners there is no BuildPulse
 * credentials file. The plan is to exchange the job's GitHub OIDC token
 * (permissions: id-token: write) at a BuildPulse endpoint for short-lived
 * credentials scoped to the org's prefix, using the same role and the same
 * session tag the runner uses. That slots in as one more source below, after
 * the runner's own, so nothing that works today changes.
 */
export const enum CredentialSource {
    Inputs = "action inputs",
    InputFile = "aws-credentials-file input",
    EnvFile = "BP_CACHE_AWS_CREDENTIALS_FILE",
    EnvKeys = "BP_CACHE_AWS_ACCESS_KEY_ID",
    ContainerRole = "container credentials",
    None = "none"
}

export interface ResolvedCredentials {
    source: CredentialSource;
    credentials?: AwsCredentialIdentityProvider;
    /** For the log line. Never contains secret material. */
    detail?: string;
}

function env(name: string): string {
    return (process.env[name] || "").trim();
}

function input(name: string): string {
    return core.getInput(name).trim();
}

export function resolveCredentials(): ResolvedCredentials {
    const inputKeyId = input("aws-access-key-id");
    const inputSecret = input("aws-secret-access-key");
    if (inputKeyId && inputSecret) {
        return {
            source: CredentialSource.Inputs,
            credentials: async () => ({
                accessKeyId: inputKeyId,
                secretAccessKey: inputSecret,
                sessionToken: input("aws-session-token") || undefined
            })
        };
    }
    if (inputKeyId || inputSecret) {
        throw new Error(
            "aws-access-key-id and aws-secret-access-key must be set together"
        );
    }

    const inputFile = input("aws-credentials-file");
    if (inputFile) {
        return fromIniSource(
            CredentialSource.InputFile,
            inputFile,
            input("aws-profile") || undefined
        );
    }

    const envFile = env("BP_CACHE_AWS_CREDENTIALS_FILE");
    if (envFile) {
        return fromIniSource(
            CredentialSource.EnvFile,
            envFile,
            input("aws-profile") || env("BP_CACHE_AWS_PROFILE") || undefined
        );
    }

    const envKeyId = env("BP_CACHE_AWS_ACCESS_KEY_ID");
    const envSecret = env("BP_CACHE_AWS_SECRET_ACCESS_KEY");
    if (envKeyId && envSecret) {
        return {
            source: CredentialSource.EnvKeys,
            credentials: async () => ({
                accessKeyId: envKeyId,
                secretAccessKey: envSecret,
                sessionToken: env("BP_CACHE_AWS_SESSION_TOKEN") || undefined
            })
        };
    }

    if (
        env("AWS_CONTAINER_CREDENTIALS_FULL_URI") ||
        env("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI")
    ) {
        return {
            source: CredentialSource.ContainerRole,
            credentials: async () => {
                if (env("AWS_CONTAINER_CREDENTIALS_FULL_URI")) {
                    const { fromHttp } = await import(
                        "@aws-sdk/credential-provider-http"
                    );
                    return fromHttp({})();
                }
                const { fromContainerMetadata } = await import(
                    "@smithy/credential-provider-imds"
                );
                return fromContainerMetadata({})();
            }
        };
    }

    return { source: CredentialSource.None };
}

function fromIniSource(
    source: CredentialSource,
    filepath: string,
    profile?: string
): ResolvedCredentials {
    return {
        source,
        detail: profile ? `${filepath} (profile ${profile})` : filepath,
        credentials: async () => {
            const { fromIni } = await import(
                "@aws-sdk/credential-provider-ini"
            );
            return fromIni({ filepath, profile, ignoreCache: true })();
        }
    };
}

export function resolveRegion(): string {
    return (
        input("aws-region") ||
        env("BP_CACHE_AWS_REGION") ||
        env("AWS_REGION") ||
        "us-west-2"
    );
}
