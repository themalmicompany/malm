{{/*
Cross-field checks that JSON Schema cannot express without if/then.
Failures stop rendering with an actionable message.
*/}}
{{- define "malm.validate" -}}
{{- if and (not .Values.image.digest) (not .Values.image.tag) }}
{{- fail "Set image.digest or image.tag." }}
{{- end }}
{{- if eq .Values.objectStore.evidenceBucket .Values.objectStore.publicationBucket }}
{{- fail "objectStore.evidenceBucket and objectStore.publicationBucket must differ." }}
{{- end }}
{{- if and (not .Values.objectStore.enabled) (not .Values.external.objectStore.endpoint) }}
{{- fail "external.objectStore.endpoint is required when objectStore.enabled is false." }}
{{- end }}
{{- if not .Values.secrets.existingSecret }}
{{- if not .Values.postgresql.enabled }}
{{- range $field := list "migratorUrl" "apiUrl" "operatorUrl" "gatewayUrl" "authUrl" }}
{{- if not (index $.Values.external.postgresql $field) }}
{{- fail (printf "external.postgresql.%s is required when postgresql.enabled is false (or set secrets.existingSecret)." $field) }}
{{- end }}
{{- end }}
{{- end }}
{{- if and (not .Values.redis.enabled) (not .Values.external.redis.url) }}
{{- fail "external.redis.url is required when redis.enabled is false (or set secrets.existingSecret)." }}
{{- end }}
{{- if not .Values.objectStore.enabled }}
{{- if or (not .Values.external.objectStore.accessKeyId) (not .Values.external.objectStore.secretAccessKey) }}
{{- fail "external.objectStore.accessKeyId and secretAccessKey are required when objectStore.enabled is false (or set secrets.existingSecret)." }}
{{- end }}
{{- end }}
{{- end }}
{{- if and .Values.modelGateway.enabled (not .Values.modelGateway.modelConfig.existingSecret) }}
{{- fail "modelGateway.modelConfig.existingSecret is required when modelGateway.enabled is true; the gateway needs the operator model configuration." }}
{{- end }}
{{- if and .Values.controller.localInstall (not (regexMatch "^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$" (toString .Values.controller.id))) }}
{{- fail "controller.id must be a lowercase UUID when controller.localInstall is true." }}
{{- end }}
{{- if .Values.controller.enabled }}
{{- if eq .Values.trials.namespace .Release.Namespace }}
{{- fail "trials.namespace must differ from the release namespace; its default-deny policy would isolate the product." }}
{{- end }}
{{- if not .Values.controller.id }}
{{- fail "controller.id is required when controller.enabled is true." }}
{{- end }}
{{- if not .Values.controller.runtimeSha256 }}
{{- fail "controller.runtimeSha256 is required when controller.enabled is true." }}
{{- end }}
{{- if not .Values.controller.computeImage }}
{{- fail "controller.computeImage (a digest-pinned sealed compute image) is required when controller.enabled is true." }}
{{- end }}
{{- if and .Values.controller.model.baseUrl (not .Values.controller.model.ca.existingSecret) }}
{{- fail "controller.model.ca.existingSecret is required when controller.model.baseUrl is set." }}
{{- end }}
{{- if and .Values.controller.enabled (not .Values.controller.networkPolicy.apiServerEndpoints) }}
{{- fail "controller.enabled requires controller.networkPolicy.apiServerEndpoints ({cidr, port} entries): the pod child runner passes them as CONTROLLER_KUBE_API_EGRESS, the only egress online child pods get." }}
{{- end }}
{{- if and .Values.controller.networkPolicy.enabled (not .Values.controller.networkPolicy.apiServerEndpoints) }}
{{- fail "controller.networkPolicy.enabled requires controller.networkPolicy.apiServerEndpoints ({cidr, port} entries); a NetworkPolicy cannot select a host-process API server by its Service ClusterIP." }}
{{- end }}
{{- if and (not .Values.postgresql.enabled) (not .Values.secrets.existingSecret) (not .Values.controller.database.existingSecret) (not .Values.external.postgresql.controllerUrl) }}
{{- fail "external.postgresql.controllerUrl is required when postgresql.enabled is false (or set controller.database.existingSecret or secrets.existingSecret)." }}
{{- end }}
{{- if and .Values.controller.nodeProxyAccess.enabled (not .Values.controller.rehearsal.enabled) (not .Values.controller.localInstall) }}
{{- fail "controller.nodeProxyAccess.enabled is allowed only with controller.rehearsal.enabled or controller.localInstall (local k3d); nodes/proxy can reach kubelet exec, and FOUND-225 must replace the configz and runningpods checks first." }}
{{- end }}
{{- if and .Values.controller.localInstall .Values.controller.rehearsal.enabled }}
{{- fail "controller.localInstall and controller.rehearsal.enabled are different install modes; set one." }}
{{- end }}
{{- if and (eq .Values.controller.trialApparmor "local-unavailable") (not .Values.controller.rehearsal.enabled) (not .Values.controller.localInstall) }}
{{- fail "controller.trialApparmor=local-unavailable requires controller.rehearsal.enabled or controller.localInstall." }}
{{- end }}
{{- if .Values.controller.rehearsal.enabled }}
{{- if ne .Values.trials.namespace "malm-rehearsal" }}
{{- fail "Rehearsal ignores CONTROLLER_NAMESPACE and uses malm-rehearsal; set trials.namespace=malm-rehearsal." }}
{{- end }}
{{- if not .Values.controller.rehearsal.inputs }}
{{- fail "controller.rehearsal.inputs is required when controller.rehearsal.enabled is true." }}
{{- end }}
{{- if and (not .Values.controller.model.baseUrl) (or (not .Values.controller.rehearsal.modelUrl) (not .Values.controller.rehearsal.modelKeySecret.name)) }}
{{- fail "Rehearsal without controller.model.baseUrl needs controller.rehearsal.modelUrl and controller.rehearsal.modelKeySecret." }}
{{- end }}
{{- else if .Values.controller.localInstall }}
{{- if not .Values.controller.protectedAddresses }}
{{- fail "controller.protectedAddresses must not be empty for a local install." }}
{{- end }}
{{- if not .Values.controller.model.baseUrl }}
{{- fail "controller.model.baseUrl is required for a local install; the controller needs real model access." }}
{{- end }}
{{- else }}
{{- if .Values.postgresql.enabled }}
{{- fail "A production controller needs an external PostgreSQL: set postgresql.enabled=false and external.postgresql.controllerUrl with sslmode=verify-full and sslrootcert=/var/lib/malm-controller/postgres-ca.crt." }}
{{- end }}
{{- if not .Values.controller.database.ca.existingSecret }}
{{- fail "controller.database.ca.existingSecret is required outside rehearsal." }}
{{- end }}
{{- if not .Values.controller.protectedAddresses }}
{{- fail "controller.protectedAddresses must not be empty outside rehearsal." }}
{{- end }}
{{- if not .Values.controller.model.baseUrl }}
{{- fail "controller.model.baseUrl is required outside rehearsal." }}
{{- end }}
{{- end }}
{{- if not .Values.controller.rehearsal.enabled }}
{{- $outsideRegistry := .Values.controller.registry }}
{{- if not (and $outsideRegistry.endpoint $outsideRegistry.caSecret.name $outsideRegistry.clientSecret.name) }}
{{- fail "Outside rehearsal (production or controller.localInstall), set controller.registry.endpoint, caSecret.name and clientSecret.name: the controller requires controller.computeImage from that registry." }}
{{- end }}
{{- /* URL.host drops a default :443 and lower-cases, so refuse :443 and compare in lower case. */}}
{{- $registryHost := $outsideRegistry.endpoint | trimPrefix "https://" | trimSuffix "/" | lower }}
{{- if hasSuffix ":443" $registryHost }}
{{- fail "controller.registry.endpoint must omit the default port :443; the controller compares controller.computeImage against the host without it." }}
{{- end }}
{{- if not (hasPrefix (printf "%s/malm/eval/compute@sha256:" $registryHost) .Values.controller.computeImage) }}
{{- fail (printf "controller.computeImage must be %s/malm/eval/compute@sha256:<digest>, on the host of controller.registry.endpoint." $registryHost) }}
{{- end }}
{{- end }}
{{- end }}
{{- if .Values.preparation.pods.enabled }}
{{- if eq .Values.preparation.namespace .Release.Namespace }}
{{- fail "preparation.namespace must differ from the release namespace; its default-deny policy would isolate the product." }}
{{- end }}
{{- if eq .Values.preparation.builder.namespace .Release.Namespace }}
{{- fail "preparation.builder.namespace must differ from the release namespace; its default-deny policy would isolate the product." }}
{{- end }}
{{- if eq .Values.preparation.builder.namespace .Values.preparation.namespace }}
{{- fail "preparation.builder.namespace must differ from preparation.namespace; the builder carries a privileged pod-security level and a relaxed admission policy that must never apply to run pods." }}
{{- end }}
{{- if not .Values.preparation.networkPolicy.apiServerEndpoints }}
{{- fail "preparation.pods.enabled requires preparation.networkPolicy.apiServerEndpoints ({cidr, port} entries): the coordinator creates its run pods through that API server allow-list." }}
{{- end }}
{{- if not .Values.preparation.networkPolicy.dnsEndpoints }}
{{- fail "preparation.pods.enabled requires preparation.networkPolicy.dnsEndpoints ({cidr, port} entries): the coordinator and networked run pods resolve hosts through them." }}
{{- end }}
{{- if not .Values.preparation.builder.image }}
{{- fail "preparation.pods.enabled requires preparation.builder.image (a digest-pinned Malm preparation builder image): the producer entry /opt/malm/eval/build-manifest.json and its Node runtime live in that image, not in upstream moby/buildkit." }}
{{- end }}
{{- end }}
{{- $registry := .Values.controller.registry }}
{{- $registryParts := compact (list $registry.endpoint $registry.caSecret.name $registry.clientSecret.name) }}
{{- if and $registryParts (lt (len $registryParts) 3) }}
{{- fail "controller.registry needs endpoint, caSecret.name and clientSecret.name together, or none of them." }}
{{- end }}
{{- if and .Values.controller.enabled .Values.controller.admissionEnabled (lt (len $registryParts) 3) }}
{{- fail "controller.admissionEnabled=true requires controller.registry.endpoint, caSecret.name and clientSecret.name: new admissions publish prepared images to the private registry." }}
{{- end }}
{{- if and .Values.controller.networkPolicy.enabled .Values.controller.registry.endpoint (not .Values.controller.networkPolicy.registryEndpoints) }}
{{- fail "controller.networkPolicy.enabled with controller.registry.endpoint requires controller.networkPolicy.registryEndpoints ({cidr, port} entries): pod-mode publication runs registry.py against the private registry over HTTPS." }}
{{- end }}
{{- if and $registryParts (not .Values.controller.enabled) }}
{{- fail "controller.registry settings require controller.enabled=true; set it, or remove the controller.registry values." }}
{{- end }}
{{- end }}
