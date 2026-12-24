/** Registries whose access tokens are also the Git tokens of one public host. */
export const GIT_HOST_OF_REGISTRY: Readonly<Record<string, string>> = { 'ghcr.io': 'github.com', 'registry.gitlab.com': 'gitlab.com' };
