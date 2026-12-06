# Runtime images

`malm server up` builds the runtime image bundle with these files.

- `local-runtime-images.ts` builds the bundle and `runtime-images.ts` exports a
  pinned image into it.
- `runtime_images.py` inspects and verifies exported image archives.
- `publish-local-runtime-images.py` loads the bundle into the local registry.
- `apps/api/scripts/build-local-artifacts.sh` runs the tool in a container.
