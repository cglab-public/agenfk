/**
 * GH-389: a card's usage, asked once for everyone who shows it - the USAGE tab
 * label beside Changed/Staged needs the total while the tab is closed, and the
 * view needs the rows. React Query's keys make that one request each.
 */
import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import type { AgEnFKItem, ItemUsage } from './types';
import { cardTotalOf, closeTotalOf, currentStepSince, summarizeCardUsage, type CardUsageSummary } from './usage';

/** Live turns land within a poll of the ingester (30 s); no need to ask faster. */
const REFRESH_MS = 15_000;

export function useCardUsage(itemId: string | null, given?: AgEnFKItem | null): {
  /** Each sub-card's usage, for where a parent's tokens went. */
  children: ItemUsage['subCards'];
  item: AgEnFKItem | null;
  summary: CardUsageSummary | null;
  isPending: boolean;
  isError: boolean;
} {
  const fetched = useQuery({
    queryKey: ['usage-item', itemId],
    queryFn: () => api.getItem(itemId!),
    enabled: !given && Boolean(itemId),
    refetchInterval: REFRESH_MS,
  });
  const item: AgEnFKItem | null = given ?? (fetched.data as AgEnFKItem | undefined) ?? null;
  // A closed card's total was recorded at close; only an open one has a current step to count.
  const since = item && !closeTotalOf(item) ? currentStepSince(item) : null;
  const live = useQuery({
    queryKey: ['token-events', itemId, since],
    queryFn: () => api.getTokenEvents({ itemId: itemId!, since: since! }),
    enabled: Boolean(itemId && since),
    refetchInterval: REFRESH_MS,
  });
  // A parent's sub-cards, for where its tokens went.
  const children = useQuery({
    queryKey: ['usage-children', itemId],
    // Archived sub-cards too: the parent's close total still counts them.
    queryFn: () => api.listItems({ parentId: itemId!, includeArchived: true }),
    enabled: Boolean(itemId),
    refetchInterval: REFRESH_MS,
  });
  const subCards = Array.isArray(children.data) ? (children.data as AgEnFKItem[]) : [];
  // An open parent has no close total: what is under it is counted as it stands now.
  const soFar = useQuery({
    queryKey: ['usage-so-far', itemId],
    queryFn: () => api.getItemUsage(itemId!),
    enabled: Boolean(item && !closeTotalOf(item) && subCards.length),
    refetchInterval: REFRESH_MS,
  });
  const usage = item && !closeTotalOf(item) ? soFar.data ?? null : null;
  const summary = item ? summarizeCardUsage(item, live.data ?? [], usage) : null;
  return {
    children: usage?.subCards ?? subCards.map((c) => ({ id: c.id, title: c.title, total: cardTotalOf(c) })),
    item,
    summary,
    // "Nothing measured" is not known until what is under the card has been asked for.
    isPending: item ? !summary?.measured && (children.isLoading || soFar.isLoading) : fetched.isPending,
    // Without what is under it, an open parent's own turns would pass for its total.
    isError: fetched.isError || (soFar.isError && !soFar.data),
  };
}
