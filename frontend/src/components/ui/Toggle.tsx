interface ToggleProps {
  checked: boolean
  onChange: (val: boolean) => void
  label?: string
  disabled?: boolean
}

export function Toggle({ checked, onChange, label, disabled = false }: ToggleProps) {
  return (
    <label className="flex items-center gap-3 cursor-pointer select-none">
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => { if (!disabled) onChange(!checked) }}
        className={[
          'relative inline-flex h-5 w-9 shrink-0 rounded-full border-2 border-transparent',
          'transition-colors duration-200 ease-in-out focus:outline-hidden focus:ring-2',
          'focus:ring-amber focus:ring-offset-2 focus:ring-offset-surface-card',
          disabled ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer',
          checked ? 'bg-amber' : 'bg-border-medium',
        ].join(' ')}
      >
        <span
          aria-hidden="true"
          className={[
            'pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow-sm',
            'transform transition duration-200 ease-in-out',
            checked ? 'translate-x-4' : 'translate-x-0',
          ].join(' ')}
        />
      </button>
      {label !== undefined && (
        <span className="text-sm text-ship-primary font-rajdhani">{label}</span>
      )}
    </label>
  )
}
