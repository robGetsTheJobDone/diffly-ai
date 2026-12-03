{{- define "diffly.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "diffly.fullname" -}}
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

{{- define "diffly.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{ include "diffly.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "diffly.selectorLabels" -}}
app.kubernetes.io/name: {{ include "diffly.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "diffly.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "diffly.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/* Secret holding DIFFLY_AUTH_TOKEN (chart-managed unless auth.existingSecret is set). */}}
{{- define "diffly.authSecret" -}}
{{- default (printf "%s-auth" (include "diffly.fullname" .)) .Values.auth.existingSecret }}
{{- end }}

{{/* Secret holding LLM API keys (chart-managed unless llm.existingSecret is set). */}}
{{- define "diffly.llmSecret" -}}
{{- default (printf "%s-llm" (include "diffly.fullname" .)) .Values.llm.existingSecret }}
{{- end }}
