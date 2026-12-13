import { useQuery } from '@tanstack/react-query'
import type { DeployJobStatusResponse } from '../../../shared/types'
import { apiFetch } from '../lib/api'

export function useJobStatus(jobId: string | null) {
  return useQuery<DeployJobStatusResponse>({
    queryKey: ['job-status', jobId],
    queryFn: async () => {
      const res = await apiFetch(`/api/jobs/${jobId!}/status`)
      if (!res.ok) throw new Error('Failed to fetch job status')
      return res.json() as Promise<DeployJobStatusResponse>
    },
    enabled: jobId !== null,
    refetchInterval: query => {
      const status = query.state.data?.status
      // Terminaux ; queued, running, deploying et verifying continuent d'être sondés.
      if (status === 'success' || status === 'error' || status === 'unknown' || status === 'interrupted') return false
      return 2000
    },
    refetchIntervalInBackground: true,
  })
}
