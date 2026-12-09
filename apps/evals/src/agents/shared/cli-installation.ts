/**
 * One agent CLI, installed in its own build stage under /opt/malm/agents/<kind>
 * and copied into a runtime image with `COPY --link`. The copied layer does not
 * depend on the layers below it, so the agent image and the reviewer image of
 * the same kind store, and download, the CLI once.
 */
export const cliInstallation = (options: {
  kind: 'claude' | 'codex' | 'opencode';
  version: string;
  /** The npm package spec and install flags, after `npm install --global`. */
  install: string;
  /** Shell commands run in the prefix directory after the install, before the version check. */
  after?: string;
  /** Dockerfile lines the agent image (not the reviewer) runs after the CLI layer. */
  setup?: string;
}) => {
  const { kind, version } = options;
  const prefix = `/opt/malm/agents/${kind}`;
  const after = options.after ? ` && (cd ${prefix} && ${options.after})` : '';
  return {
    id: `${kind}@${version}`,
    stage: `FROM runtime-base AS ${kind}-cli
RUN npm install --global --prefix ${prefix} ${options.install} && rm -rf /root/.npm${after} && ${prefix}/bin/${kind} --version | grep -Fq ${version}`,
    layer: `COPY --link --from=${kind}-cli ${prefix}/ ${prefix}/
RUN ln -s ${prefix}/bin/${kind} /usr/local/bin/${kind}`,
    setup: options.setup ?? '',
  };
};
