import type { TaxProjection as Projection } from '@hermes/shared';

export type { TaxLine as Line, TaxReturnResult as ReturnResult, TaxAdvice as Advice, TaxWhatIfChange as WhatIf } from '@hermes/shared';

export type TaxProjection = Required<Projection>;
export type TaxNote = TaxProjection['notes'][number];
