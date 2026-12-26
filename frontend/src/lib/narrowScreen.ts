// Écran plus étroit que le breakpoint sm de Tailwind (40rem) : la sidebar dépliée s'y superpose au contenu.
export const NARROW_SCREEN_QUERY = '(max-width: 39.999rem)'

// false si matchMedia est absent (environnement de test sans DOM complet) : comportement grand écran par défaut.
export function isNarrowScreen(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(NARROW_SCREEN_QUERY).matches
}
