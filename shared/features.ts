// Résumés LLM désactivés jusqu'à la V2. Sans changelog réel (l'étape « GitHub Releases » du
// sondage, spécification interne §5, n'est pas implémentée), le LLM ne recevait que le nom de l'image
// et inventait des « changements typiques ». Tant que ce drapeau est faux :
// - backend : getLLMClient() renvoie null quelles que soient les variables LLM_* - aucun appel
//   LLM (sondage, test de connexion) ;
// - frontend : bloc LLM et ligne « LLM » des Connexions masqués dans Paramètres.
// Réactivation : passer à true (les résumés déjà stockés n'ont jamais été effacés).
// `as boolean` : le type littéral `false` ferait de chaque test un « toujours faux » pour le lint.
export const LLM_SUMMARIES_ENABLED = false as boolean
