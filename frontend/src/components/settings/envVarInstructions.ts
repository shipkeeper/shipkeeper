export type IntegrationKey = 'ntfy' | 'dockerhub' | 'airflow' | 'llm'

export interface EnvVarInstructions {
  titleKey: string
  vars: Record<string, string>
  docsAnchor: string
  noteKey?: string
}

export const ENV_VAR_INSTRUCTIONS: Record<IntegrationKey, EnvVarInstructions> = {
  ntfy: {
    titleKey: 'settings.connection.ntfy',
    vars: {
      NTFY_URL: 'https://ntfy.sh',
      NTFY_TOPIC: 'shipkeeper-notifications',
      NTFY_TOKEN: 'tk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
    },
    docsAnchor: '/docs/configuration.md#ntfy',
    noteKey: 'settings.connection.setupModal.ntfyTokenNote',
  },
  dockerhub: {
    titleKey: 'settings.connection.dockerhub',
    vars: {
      DOCKERHUB_USERNAME: 'myusername',
      DOCKERHUB_TOKEN: 'dckr_pat_xxxxxxxxxxxxxxxxxxxx',
    },
    docsAnchor: '/docs/configuration.md#docker-hub',
  },
  airflow: {
    titleKey: 'settings.connection.airflow',
    vars: {
      AIRFLOW_URL: 'https://airflow.example.com',
      AIRFLOW_TOKEN: 'xxxxxxxxxxxxxxxxxxxx',
    },
    docsAnchor: '/docs/configuration.md#airflow',
  },
  llm: {
    titleKey: 'settings.connection.llm',
    vars: {
      LLM_PLATFORM: 'ollama',
      LLM_URL: 'http://localhost:11434',
      LLM_MODEL: 'llama3',
      LLM_API_KEY: 'xxxxxxxxxxxxxxxxxxxx',
    },
    docsAnchor: '/docs/configuration.md#llm',
  },
}
