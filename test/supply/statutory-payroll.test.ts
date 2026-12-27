import { describe, expect, it } from 'vitest';

import {
  bankFileCsv,
  computeStatutory,
  DEFAULT_PAYROLL_PROFILE,
  DEFAULT_PAYROLL_SETTINGS,
  monthlyPay,
  monthlyTdsIndia,
} from '../../src/people-hr/statutory.js';

describe('statutory payroll', () => {
  it('converts compensation frequencies to a monthly gross', () => {
    expect(monthlyPay(120000, 'annual')).toBe(10000);
    expect(monthlyPay(50000, 'monthly')).toBe(50000);
  });

  it('computes India PF, ESI, professional tax and net pay', () => {
    const result = computeStatutory({
      gross: 20000,
      settings: DEFAULT_PAYROLL_SETTINGS,
      profile: DEFAULT_PAYROLL_PROFILE,
      benefits: [],
      loanRecovery: 0,
    });
    expect(result.basic).toBe(10000);
    expect(result.pfEmployee).toBe(1200);
    expect(result.pfEmployer).toBe(1200);
    expect(result.esiEmployee).toBe(150);
    expect(result.esiEmployer).toBe(650);
    expect(result.professionalTax).toBe(0);
    expect(result.net).toBe(result.gross - result.deductions);
    expect(result.employerCost).toBe(1850);
  });

  it('caps PF wages and drops ESI above the ceiling', () => {
    const result = computeStatutory({
      gross: 80000,
      settings: DEFAULT_PAYROLL_SETTINGS,
      profile: DEFAULT_PAYROLL_PROFILE,
      benefits: [],
      loanRecovery: 1500,
    });
    expect(result.basic).toBe(40000);
    expect(result.pfEmployee).toBe(1800);
    expect(result.esiEmployee).toBe(0);
    expect(result.professionalTax).toBe(200);
    expect(result.loanRecovery).toBe(1500);
    expect(result.incomeTax).toBe(monthlyTdsIndia(80000, 'new'));
  });

  it('deducts benefit premiums by coverage level', () => {
    const result = computeStatutory({
      gross: 40000,
      settings: { ...DEFAULT_PAYROLL_SETTINGS, pfEnabled: false, esiEnabled: false, ptEnabled: false, tdsEnabled: false },
      profile: DEFAULT_PAYROLL_PROFILE,
      benefits: [{ name: 'Health', employeePremium: 400, employerPremium: 800, coverageLevel: 'family' }],
      loanRecovery: 0,
    });
    expect(result.benefitsEmployee).toBe(1000);
    expect(result.benefitsEmployer).toBe(2000);
    expect(result.net).toBe(39000);
  });

  it('writes an India NEFT bank file', () => {
    const csv = bankFileCsv(
      [
        {
          employeeName: 'Asha Rao',
          employeeCode: 'E-12',
          account: '1234567890',
          ifsc: 'HDFC0001234',
          bankName: 'HDFC',
          amount: 18450.5,
          narration: 'Dec 2026 payroll',
        },
      ],
      'IN',
    );
    expect(csv).toContain('IFSC');
    expect(csv).toContain('HDFC0001234');
    expect(csv).toContain('18450.50');
  });
});
