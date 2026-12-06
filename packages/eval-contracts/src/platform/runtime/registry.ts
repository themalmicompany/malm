/**
 * The registry reference a deployment publishes every catalog runtime image at.
 * The catalog's `image_id` is the digest, so the tag half is the same digest
 * without its `sha256:` prefix and the pull is pinned by digest.
 *
 * Both the controller's reviewer placement and the preparation worker form this
 * reference from the same catalog image. Cloud and local differ only in the
 * registry host (the configured private registry, or lane F's k3d registry).
 */
export const runtimeRegistryReference = (registryHost: string, imageId: string) =>
  `${registryHost}/malm/runtime/${imageId.slice(7)}@${imageId}`;
