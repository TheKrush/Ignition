import type { FrequencySort } from './approval-diagnostics';

type View = 'summary' | 'resources' | 'persistence' | 'observations';

/** User prompts and document display stay outside the serialized storage-action queue. */
export async function showApprovalDiagnostics(ui: {
  chooseView(): Promise<View | undefined>;
  chooseSort(): Promise<FrequencySort | undefined>;
  choosePage(max: number): Promise<number | undefined>;
  summary(): Promise<string>;
  frequencies(kind: 'resources' | 'persistence', page: number, sort: FrequencySort): Promise<string>;
  details(page: number): Promise<string>;
  show(title: string, content: string): Promise<void>;
}): Promise<void> {
  const view = await ui.chooseView();
  if (!view) return;
  if (view === 'summary') return ui.show('Approval Diagnostics', await ui.summary());
  if (view === 'observations') {
    const page = await ui.choosePage(250);
    if (page !== undefined) await ui.show('Approval Observations', await ui.details(page));
    return;
  }
  const sort = await ui.chooseSort();
  if (!sort) return;
  const page = await ui.choosePage(1600);
  if (page !== undefined) await ui.show('Approval Frequencies', await ui.frequencies(view, page, sort));
}
