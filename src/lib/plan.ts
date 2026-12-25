import { createContext, useContext } from 'react';

// The company's plan and this month's usage (my_plan(), migration 0011).
export interface PlanInfo {
  plan: 'free' | 'pro';
  plan_until: string | null;
  period_start: string;
  resets_on: string; // YYYY-MM-DD, the 1st of next month
  limits: { ai_tenders: number; questions: number; recipients: number };
  used: { ai_tenders: number; questions: number; recipients: number };
}

export const PRICES = { month: 299, year: 2990 };

export const PlanCtx = createContext<{ plan: PlanInfo | null; refresh: () => Promise<PlanInfo | null> }>({
  plan: null,
  refresh: async () => null,
});
export const usePlan = () => useContext(PlanCtx);

export const rand = (n: number) => `R${n.toLocaleString('en-ZA').replace(/\u00a0/g, ',')}`;
