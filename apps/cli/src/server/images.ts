/**
 * Pinned local tool images. A fresh machine only needs Docker, so k3d, Helm and
 * kubectl run as pinned images rather than host installs. Digest pins keep the
 * same binary across upgrades; the tag is only for a readable `docker images`.
 *
 * - k3d is the upstream project's own image; it talks to the host daemon through
 *   the mounted Docker socket.
 * - Helm is the Alpine-published image, the long-standing way to run Helm in a
 *   container.
 * - kubectl is the Kubernetes project's own image from registry.k8s.io.
 * - k3s carries the tag and the digest, so the node image cannot drift within
 *   the minor version kubectl is pinned to.
 */
export const k3dImage =
  'ghcr.io/k3d-io/k3d:5.9.0@sha256:6c1e2bd3b80185499ee6fd2315077e712c6cfa92279dc4bfd7645a5f992a1937';
export const helmImage =
  'alpine/helm:3.22.1@sha256:8191701ad1f82ee3695c87211fcbfe6d7b1bb7df92ac1c8de9ccdb0995a6a2c1';
export const kubectlImage =
  'registry.k8s.io/kubectl:v1.33.4@sha256:261a9ed843eb68e3d50da132245e2221d75ca19504130e47bd32788c0ff339a0';

/** k3s node image, pinned by tag and digest; k3d passes it to the host Docker daemon. */
export const k3sImage =
  'rancher/k3s:v1.33.4-k3s1@sha256:31a85202039b95a75781d537b35e5756ded4b43949f8e1f9f3db8e69d3b73497';

export const apiImageRepository = 'malm/api';

/**
 * The local build tag, distinct from the `development` tag a contributor's own
 * image builds use; the content tag derived from the image ID is what Helm gets.
 */
export const apiBuildImage = `${apiImageRepository}:local-server`;

/** The controller and compute images the local registry serves to the cluster. */
export const controllerImageRepository = 'malm/controller';
export const controllerBuildImage = `${controllerImageRepository}:local-server`;
export const computeImageRepository = 'malm/eval/compute';
export const computeBuildImage = `${computeImageRepository}:local-server`;
/** The sealed preparation builder the controller schedules in pod mode. */
export const preparationBuilderRepository = 'malm/preparation-builder';
export const preparationBuilderBuildImage = `${preparationBuilderRepository}:local-server`;

/**
 * The push tool, pinned by tag and digest. Skopeo is the one small client that
 * pushes a `docker save` archive with a mounted client certificate and CA; it
 * reports the pushed manifest digest, and the index carries amd64 and arm64.
 */
export const pushToolImage =
  'quay.io/skopeo/stable:v1.19.0@sha256:77e6c8901f6976bdfa87b8b14c40b96de754794c492d8ed295f77fba1454a4ab';

/** Docker tag for a built image, derived from its content-addressed image ID. */
export const contentImageTag = (imageId: string): string =>
  `sha-${imageId.slice('sha256:'.length, 19)}`;

/**
 * The API image's content tag; the controller and compute images use the same scheme.
 * @alias
 */
export const apiContentTag = contentImageTag;

/** Every repository `malm server up` builds; `malm server down --remove-images` deletes their tags. */
export const localImageRepositories = [
  apiImageRepository,
  controllerImageRepository,
  computeImageRepository,
  preparationBuilderRepository,
];
