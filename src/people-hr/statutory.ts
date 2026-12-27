import { money } from '../supply/common.js';

export type PayrollCountry = 'IN' | 'US' | 'GB';

export type PayrollSettings = {
  country: PayrollCountry;
  pfEnabled: boolean;
  esiEnabled: boolean;
  ptEnabled: boolean;
  tdsEnabled: boolean;
  pfWageCeiling: number;
  esiWageCeiling: number;
  basicPercent: number;
  ptState: string;
};

export type PayrollProfile = {
  pfApplicable: boolean;
  esiApplicable: boolean;
  ptState: string | null;
  taxRegime: 'new' | 'old';
};

export type BenefitDeduction = {
  name: string;
  employeePremium: number;
  employerPremium: number;
  coverageLevel: string;
};

export type StatutoryInput = {
  gross: number;
  settings: PayrollSettings;
  profile: PayrollProfile;
  benefits: readonly BenefitDeduction[];
  loanRecovery: number;
  extraDeductions?: number;
};

export type StatutoryResult = {
  gross: number;
  basic: number;
  deductions: number;
  net: number;
  employerCost: number;
  pfEmployee: number;
  pfEmployer: number;
  esiEmployee: number;
  esiEmployer: number;
  professionalTax: number;
  incomeTax: number;
  ficaEmployee: number;
  ficaEmployer: number;
  nationalInsurance: number;
  benefitsEmployee: number;
  benefitsEmployer: number;
  loanRecovery: number;
  extraDeductions: number;
  components: Record<string, unknown>;
};

export const DEFAULT_PAYROLL_SETTINGS: PayrollSettings = {
  country: 'IN',
  pfEnabled: true,
  esiEnabled: true,
  ptEnabled: true,
  tdsEnabled: true,
  pfWageCeiling: 15000,
  esiWageCeiling: 21000,
  basicPercent: 50,
  ptState: 'KA',
};

export const DEFAULT_PAYROLL_PROFILE: PayrollProfile = {
  pfApplicable: true,
  esiApplicable: true,
  ptState: null,
  taxRegime: 'new',
};

const COVERAGE: Record<string, number> = {
  employee: 1,
  employee_spouse: 1.75,
  family: 2.5,
};

export function monthlyPay(basePay: number, frequency: string): number {
  if (frequency === 'annual') return money(basePay / 12);
  if (frequency === 'weekly') return money((basePay * 52) / 12);
  if (frequency === 'biweekly') return money((basePay * 26) / 12);
  return money(basePay);
}

export function coverageFactor(level: string): number {
  return COVERAGE[level] ?? 1;
}

export function computeStatutory(input: StatutoryInput): StatutoryResult {
  const gross = money(Math.max(0, input.gross));
  const basic = money(gross * (Math.min(100, Math.max(0, input.settings.basicPercent)) / 100));
  const loanRecovery = money(Math.max(0, input.loanRecovery));
  const extraDeductions = money(Math.max(0, input.extraDeductions ?? 0));

  let pfEmployee = 0;
  let pfEmployer = 0;
  let esiEmployee = 0;
  let esiEmployer = 0;
  let professionalTax = 0;
  let incomeTax = 0;
  let ficaEmployee = 0;
  let ficaEmployer = 0;
  let nationalInsurance = 0;

  if (input.settings.country === 'IN') {
    if (input.settings.pfEnabled && input.profile.pfApplicable) {
      const wage = Math.min(basic, input.settings.pfWageCeiling);
      pfEmployee = money(wage * 0.12);
      pfEmployer = money(wage * 0.12);
    }
    if (input.settings.esiEnabled && input.profile.esiApplicable && gross > 0 && gross <= input.settings.esiWageCeiling) {
      esiEmployee = money(gross * 0.0075);
      esiEmployer = money(gross * 0.0325);
    }
    if (input.settings.ptEnabled) {
      professionalTax = professionalTaxIndia(gross, input.profile.ptState || input.settings.ptState);
    }
    if (input.settings.tdsEnabled) {
      incomeTax = monthlyTdsIndia(gross, input.profile.taxRegime);
    }
  } else if (input.settings.country === 'US') {
    ficaEmployee = money(gross * 0.0765);
    ficaEmployer = money(gross * 0.0765);
    if (input.settings.tdsEnabled) incomeTax = monthlyFederalUs(gross);
  } else {
    nationalInsurance = monthlyNiUk(gross);
    if (input.settings.tdsEnabled) incomeTax = monthlyPayeUk(gross);
  }

  let benefitsEmployee = 0;
  let benefitsEmployer = 0;
  const benefitLines: { name: string; employee: number; employer: number }[] = [];
  for (const plan of input.benefits) {
    const factor = coverageFactor(plan.coverageLevel);
    const employee = money(plan.employeePremium * factor);
    const employer = money(plan.employerPremium * factor);
    benefitsEmployee = money(benefitsEmployee + employee);
    benefitsEmployer = money(benefitsEmployer + employer);
    if (employee > 0 || employer > 0) benefitLines.push({ name: plan.name, employee, employer });
  }

  const deductions = money(
    pfEmployee +
      esiEmployee +
      professionalTax +
      incomeTax +
      ficaEmployee +
      nationalInsurance +
      benefitsEmployee +
      loanRecovery +
      extraDeductions,
  );
  const net = money(Math.max(0, gross - deductions));
  const employerCost = money(pfEmployer + esiEmployer + ficaEmployer + benefitsEmployer);

  const components: Record<string, unknown> = { basic };
  if (pfEmployee) components.pf = pfEmployee;
  if (esiEmployee) components.esi = esiEmployee;
  if (professionalTax) components.professional_tax = professionalTax;
  if (incomeTax) components[input.settings.country === 'GB' ? 'paye' : input.settings.country === 'US' ? 'federal_tax' : 'tds'] = incomeTax;
  if (ficaEmployee) components.fica = ficaEmployee;
  if (nationalInsurance) components.national_insurance = nationalInsurance;
  if (benefitsEmployee) components.benefits = benefitsEmployee;
  if (loanRecovery) components.loan = loanRecovery;
  if (extraDeductions) components.other_deduction = extraDeductions;
  components.employer = {
    pf: pfEmployer,
    esi: esiEmployer,
    fica: ficaEmployer,
    benefits: benefitsEmployer,
    total: employerCost,
  };
  if (benefitLines.length) components.benefitPlans = benefitLines;

  return {
    gross,
    basic,
    deductions,
    net,
    employerCost,
    pfEmployee,
    pfEmployer,
    esiEmployee,
    esiEmployer,
    professionalTax,
    incomeTax,
    ficaEmployee,
    ficaEmployer,
    nationalInsurance,
    benefitsEmployee,
    benefitsEmployer,
    loanRecovery,
    extraDeductions,
    components,
  };
}

export function professionalTaxIndia(gross: number, state: string): number {
  const code = state.trim().toUpperCase();
  if (code === 'KA') return gross >= 25000 ? 200 : 0;
  if (code === 'MH') {
    if (gross <= 7500) return 0;
    if (gross <= 10000) return 175;
    return 200;
  }
  if (gross < 15000) return 0;
  if (gross < 25000) return 150;
  return 200;
}

/** Simplified India TDS: annualise monthly gross, apply new-regime slabs and 87A, divide by 12. */
export function monthlyTdsIndia(monthlyGross: number, regime: 'new' | 'old'): number {
  const annual = money(monthlyGross * 12);
  const standard = regime === 'new' ? 75000 : 50000;
  const taxable = Math.max(0, annual - standard);
  const tax = regime === 'new' ? taxNewRegime(taxable) : taxOldRegime(taxable);
  const rebateCap = regime === 'new' ? 1_200_000 : 500_000;
  const afterRebate = taxable <= rebateCap ? 0 : tax;
  const cess = money(afterRebate * 0.04);
  return money((afterRebate + cess) / 12);
}

function taxNewRegime(taxable: number): number {
  return slabTax(taxable, [
    [400_000, 0],
    [800_000, 0.05],
    [1_200_000, 0.1],
    [1_600_000, 0.15],
    [2_000_000, 0.2],
    [2_400_000, 0.25],
    [Infinity, 0.3],
  ]);
}

function taxOldRegime(taxable: number): number {
  return slabTax(taxable, [
    [250_000, 0],
    [500_000, 0.05],
    [1_000_000, 0.2],
    [Infinity, 0.3],
  ]);
}

function slabTax(taxable: number, slabs: readonly [number, number][]): number {
  let remaining = taxable;
  let floor = 0;
  let tax = 0;
  for (const [ceiling, rate] of slabs) {
    const band = Math.min(remaining, ceiling - floor);
    if (band <= 0) break;
    tax += band * rate;
    remaining -= band;
    floor = ceiling;
  }
  return money(tax);
}

function monthlyFederalUs(monthlyGross: number): number {
  const annual = monthlyGross * 12;
  const taxable = Math.max(0, annual - 14600);
  const tax = slabTax(taxable, [
    [11600, 0.1],
    [47150, 0.12],
    [100525, 0.22],
    [191950, 0.24],
    [243725, 0.32],
    [609350, 0.35],
    [Infinity, 0.37],
  ]);
  return money(tax / 12);
}

function monthlyPayeUk(monthlyGross: number): number {
  const annual = monthlyGross * 12;
  const taxable = Math.max(0, annual - 12570);
  const tax = slabTax(taxable, [
    [37700, 0.2],
    [125140, 0.4],
    [Infinity, 0.45],
  ]);
  return money(tax / 12);
}

function monthlyNiUk(monthlyGross: number): number {
  const annual = monthlyGross * 12;
  if (annual <= 12570) return 0;
  const main = Math.min(annual, 50270) - 12570;
  const upper = Math.max(0, annual - 50270);
  return money((main * 0.08 + upper * 0.02) / 12);
}

export function bankFileCsv(
  rows: readonly {
    employeeName: string;
    employeeCode: string | null;
    account: string | null;
    ifsc: string | null;
    bankName: string | null;
    amount: number;
    narration: string;
  }[],
  country: PayrollCountry,
): string {
  const header =
    country === 'IN'
      ? ['Beneficiary name', 'Account number', 'IFSC', 'Bank', 'Amount', 'Employee code', 'Narration']
      : ['Beneficiary name', 'Account number', 'Routing / sort', 'Bank', 'Amount', 'Employee code', 'Narration'];
  const lines = [header.join(',')];
  for (const row of rows) {
    lines.push(
      [row.employeeName, row.account ?? '', row.ifsc ?? '', row.bankName ?? '', row.amount.toFixed(2), row.employeeCode ?? '', row.narration]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

function csvCell(value: string): string {
  if (/[",\n]/.test(value)) return `"${value.replaceAll('"', '""')}"`;
  return value;
}
