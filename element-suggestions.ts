export type PageElementSuggestion = { name: string; type: 'input' | 'button' };
export type ElementSuggestion =
  | PageElementSuggestion
  | { name: 'tab'; type: 'browser-switch-page' | 'browser-new-page' };

export function buildElementSuggestions(
  pageElements: readonly PageElementSuggestion[],
  pageCount: number,
  query = '',
): ElementSuggestion[] {
  const suggestions: ElementSuggestion[] = [...pageElements];
  if (pageCount > 1) {
    suggestions.push({ name: 'tab', type: 'browser-switch-page' });
  }
  suggestions.push({ name: 'tab', type: 'browser-new-page' });

  const search = query.trim().toLocaleLowerCase();
  return search
    ? suggestions.filter((suggestion) =>
      suggestion.name.toLocaleLowerCase().includes(search) ||
      suggestion.type.toLocaleLowerCase().includes(search)
    )
    : suggestions;
}
