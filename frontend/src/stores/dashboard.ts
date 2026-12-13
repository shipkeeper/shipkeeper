import { create } from 'zustand'

interface DashboardState {
  selectedEnvId: number | null
  setSelectedEnvId: (id: number | null) => void
}

export const useDashboardStore = create<DashboardState>()((set) => ({
  selectedEnvId: null,
  setSelectedEnvId: (id) => set({ selectedEnvId: id }),
}))
