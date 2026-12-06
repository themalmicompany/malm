import { controllerComputeWorkspace } from '@malm/eval-contracts';

export const computePodSpec = (
  name: string,
  image: string,
  captureNode?: string,
  localInstall = false,
) => {
  const resources = { cpu: '500m', memory: '768Mi' };
  return {
    nodeSelector: {
      'malm.io/compute': 'true',
      'malm.io/trial-profile': 'split-v1',
      ...(captureNode ? { 'kubernetes.io/hostname': captureNode } : {}),
    },
    ...(localInstall
      ? {
          tolerations: [
            { key: 'malm.io/child-pids', operator: 'Equal', value: '192', effect: 'NoSchedule' },
          ],
        }
      : {}),
    restartPolicy: 'Never',
    automountServiceAccountToken: false,
    ...(captureNode ? {} : { serviceAccountName: name }),
    enableServiceLinks: false,
    securityContext: {
      runAsNonRoot: true,
      runAsUser: 2000,
      runAsGroup: 2000,
      fsGroup: 2000,
      fsGroupChangePolicy: 'OnRootMismatch',
      seccompProfile: { type: 'RuntimeDefault' },
    },
    containers: [
      {
        name: 'runtime',
        image,
        command: ['/usr/bin/tini', '-g', '--', '/usr/bin/sleep', 'infinity'],
        resources: { requests: resources, limits: resources },
        securityContext: {
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ['ALL'] },
        },
        env: [
          {
            name: 'MALM_RUNTIME_POD_UID',
            valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } },
          },
          {
            name: 'MALM_RUNTIME_NODE_NAME',
            valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } },
          },
          {
            name: 'MALM_RUNTIME_NAMESPACE',
            valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } },
          },
        ],
        volumeMounts: [
          { name: 'workspace', mountPath: controllerComputeWorkspace },
          { name: 'scratch', mountPath: '/tmp' },
          ...(captureNode
            ? []
            : [
                {
                  name: 'api-access',
                  mountPath: '/var/run/secrets/kubernetes.io/serviceaccount',
                  readOnly: true,
                },
              ]),
        ],
      },
    ],
    volumes: [
      { name: 'workspace', persistentVolumeClaim: { claimName: name } },
      { name: 'scratch', emptyDir: { sizeLimit: '128Mi' } },
      ...(captureNode
        ? []
        : [
            {
              name: 'api-access',
              projected: {
                defaultMode: 0o440,
                sources: [
                  { serviceAccountToken: { path: 'token', expirationSeconds: 600 } },
                  {
                    configMap: {
                      name: 'kube-root-ca.crt',
                      items: [{ key: 'ca.crt', path: 'ca.crt' }],
                    },
                  },
                ],
              },
            },
          ]),
    ],
  };
};
