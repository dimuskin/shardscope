{{- define "shardscope.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "shardscope.fullname" -}}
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

{{- define "shardscope.selectorLabels" -}}
app.kubernetes.io/name: {{ include "shardscope.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "shardscope.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{ include "shardscope.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/* Image: image.tag if set, else appVersion; the demo data lives in the -demo image. */}}
{{- define "shardscope.image" -}}
{{- $tag := .Values.image.tag | default (printf "%s%s" .Chart.AppVersion (ternary "-demo" "" (.Values.cluster.mock | default false))) -}}
{{- printf "%s:%s" .Values.image.repository $tag -}}
{{- end }}

{{/* Exactly one of cluster.eck.name, cluster.url, cluster.mock. */}}
{{- define "shardscope.validate" -}}
{{- $c := .Values.cluster }}
{{- $n := 0 }}
{{- if $c.eck.name }}{{ $n = add1 $n }}{{ end }}
{{- if $c.url }}{{ $n = add1 $n }}{{ end }}
{{- if $c.mock }}{{ $n = add1 $n }}{{ end }}
{{- if ne (int $n) 1 }}
{{- fail "set exactly one of cluster.eck.name, cluster.url or cluster.mock=true" }}
{{- end }}
{{- if and .Values.auth.existingSecret (or .Values.auth.apiKey .Values.auth.username .Values.auth.password) }}
{{- fail "set either auth.existingSecret or auth.apiKey / auth.username+password, not both" }}
{{- end }}
{{- end }}

{{- define "shardscope.url" -}}
{{- if .Values.cluster.eck.name -}}
https://{{ .Values.cluster.eck.name }}-es-http.{{ .Release.Namespace }}.svc:9200
{{- else -}}
{{ .Values.cluster.url }}
{{- end -}}
{{- end }}

{{- define "shardscope.caSecret" -}}
{{- if .Values.tls.caSecret.name -}}
{{ .Values.tls.caSecret.name }}
{{- else if .Values.cluster.eck.name -}}
{{ .Values.cluster.eck.name }}-es-http-certs-public
{{- end -}}
{{- end }}

{{- define "shardscope.authSecret" -}}
{{- if .Values.auth.existingSecret -}}
{{ .Values.auth.existingSecret }}
{{- else if or .Values.auth.apiKey .Values.auth.username -}}
{{ include "shardscope.fullname" . }}
{{- end -}}
{{- end }}
