{{/*
Chart name and fullname.
*/}}
{{- define "malm.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "malm.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "malm.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "malm.labels" -}}
helm.sh/chart: {{ include "malm.chart" . }}
{{ include "malm.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "malm.selectorLabels" -}}
app.kubernetes.io/name: {{ include "malm.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "malm.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "malm.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/* Image reference from a {repository, tag, digest} map. */}}
{{- define "malm.image" -}}
{{- if .digest }}
{{- printf "%s@%s" .repository .digest }}
{{- else }}
{{- printf "%s:%s" .repository .tag }}
{{- end }}
{{- end }}

{{/* Secret holding the built-in sign-in credentials (a pre-install/pre-upgrade hook). */}}
{{- define "malm.authSecretName" -}}
{{- if .Values.secrets.existingSecret }}
{{- .Values.secrets.existingSecret }}
{{- else }}
{{- printf "%s-auth-credentials" (include "malm.fullname" .) }}
{{- end }}
{{- end }}

{{/* Secret holding every generated and configured credential. */}}
{{- define "malm.credentialsSecretName" -}}
{{- if .Values.secrets.existingSecret }}
{{- .Values.secrets.existingSecret }}
{{- else }}
{{- printf "%s-credentials" (include "malm.fullname" .) }}
{{- end }}
{{- end }}

{{- define "malm.postgresHost" -}}
{{- printf "%s-postgresql" (include "malm.fullname" .) }}
{{- end }}

{{- define "malm.redisHost" -}}
{{- printf "%s-redis" (include "malm.fullname" .) }}
{{- end }}

{{- define "malm.objectStoreHost" -}}
{{- printf "%s-object-store" (include "malm.fullname" .) }}
{{- end }}

{{- define "malm.controllerName" -}}
{{- printf "%s-controller" (include "malm.fullname" .) }}
{{- end }}

{{- define "malm.childServiceAccountName" -}}
{{- printf "%s-child" (include "malm.fullname" .) }}
{{- end }}

{{/* Dedicated ServiceAccount for the hosted preparation coordinator (FOUND-279). */}}
{{- define "malm.preparationCoordinatorName" -}}
{{- printf "%s-preparation-coordinator" (include "malm.fullname" .) }}
{{- end }}

{{/* Dedicated ServiceAccount for the per-preparation BuildKit pod (FOUND-279). */}}
{{- define "malm.preparationBuilderName" -}}
{{- printf "%s-preparation-builder" (include "malm.fullname" .) }}
{{- end }}

{{/* Registry-qualified mirrored BuildKit image: the controller registry host,
the repository path and the pinned digest. The kubelet cannot pull the
repository form, so this is what the builder pod and the Deployment name. It
falls back to preparation.builder.image when no registry endpoint is set. */}}
{{- define "malm.preparationBuilderImage" -}}
{{- $image := .Values.preparation.builder.image }}
{{- $parts := splitList "@" $image }}
{{- $repository := first $parts }}
{{- $digest := last $parts }}
{{- $registryHost := .Values.controller.registry.endpoint | trimPrefix "https://" | trimSuffix "/" | lower }}
{{- if $registryHost }}
{{- $repositoryPath := $repository }}
{{- if hasPrefix (printf "%s/" $registryHost) $repository }}
{{- $repositoryPath = trimPrefix (printf "%s/" $registryHost) $repository }}
{{- end }}
{{- printf "%s/%s@%s" $registryHost $repositoryPath $digest }}
{{- else }}
{{- $image }}
{{- end }}
{{- end }}

{{/* The controller image is separate from the API image. */}}
{{- define "malm.controllerImage" -}}
{{- include "malm.image" .Values.controller.image }}
{{- end }}

{{/* Secret holding the controller database URL. With generated credentials it
is the pre-install/pre-upgrade hook Secret, so the migrate hook can read its
password before the release's main Secret exists. */}}
{{- define "malm.controllerDatabaseSecretName" -}}
{{- if .Values.controller.database.existingSecret -}}
{{- .Values.controller.database.existingSecret -}}
{{- else if and .Values.controller.enabled (not .Values.secrets.existingSecret) -}}
{{- printf "%s-controller-credentials" (include "malm.fullname" .) -}}
{{- else -}}
{{- include "malm.credentialsSecretName" . -}}
{{- end -}}
{{- end }}

{{- define "malm.objectStoreEndpoint" -}}
{{- if .Values.objectStore.enabled }}
{{- printf "http://%s:8333" (include "malm.objectStoreHost" .) }}
{{- else }}
{{- .Values.external.objectStore.endpoint }}
{{- end }}
{{- end }}

{{- define "malm.telemetryServiceVersion" -}}
{{- default .Chart.AppVersion .Values.telemetry.serviceVersion }}
{{- end }}

{{/* Restricted pod and container security contexts. */}}
{{- define "malm.podSecurityContext" -}}
runAsNonRoot: true
runAsUser: {{ . }}
runAsGroup: {{ . }}
fsGroup: {{ . }}
fsGroupChangePolicy: OnRootMismatch
seccompProfile:
  type: RuntimeDefault
{{- end }}

{{- define "malm.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop:
    - ALL
{{- end }}

{{/* Small fixed requests/limits for short-lived init and migration containers. */}}
{{- define "malm.initResources" -}}
requests:
  cpu: 25m
  memory: 32Mi
limits:
  cpu: 250m
  memory: 256Mi
{{- end }}

{{- define "malm.migrationResources" -}}
requests:
  cpu: 100m
  memory: 128Mi
limits:
  cpu: 500m
  memory: 512Mi
{{- end }}

{{/* Names of the generated TLS objects for the model gateway. */}}
{{- define "malm.modelGatewayTlsSecretName" -}}
{{- if .Values.modelGateway.tls.existingSecret }}
{{- .Values.modelGateway.tls.existingSecret }}
{{- else }}
{{- printf "%s-model-gateway-tls" (include "malm.fullname" .) }}
{{- end }}
{{- end }}

{{- define "malm.modelGatewayServiceName" -}}
{{- printf "%s-model-gateway" (include "malm.fullname" .) }}
{{- end }}

{{/*
Init container that copies the connection key Secret into a memory-backed
emptyDir as 0400. The API refuses any key file with group or other bits, and a
Secret volume cannot be 0400 for a non-root fsGroup reader, so the copy is the
file the application reads. Takes root, a rendered image, pullPolicy and user.
*/}}
{{- define "malm.connectionKeysInit" -}}
- name: install-connection-keys
  image: {{ .image }}
  imagePullPolicy: {{ .pullPolicy }}
  command:
    - install
    - -m
    - "0400"
    - /run/connection-keys-secret/{{ .root.Values.connections.key }}
    - /run/malm/connection-keys.json
  resources:
    {{- include "malm.initResources" .root | nindent 4 }}
  securityContext:
    {{- include "malm.containerSecurityContext" .root | nindent 4 }}
    runAsUser: {{ .user }}
  volumeMounts:
    - name: connection-keys-secret
      mountPath: /run/connection-keys-secret
      readOnly: true
    - name: connection-keys
      mountPath: /run/malm
{{- end }}

{{- define "malm.connectionKeysVolumes" -}}
- name: connection-keys-secret
  secret:
    secretName: {{ .Values.connections.existingSecret }}
    # 0440 octal
    defaultMode: 288
- name: connection-keys
  emptyDir:
    medium: Memory
{{- end }}
