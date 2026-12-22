import { measure } from './support/stall-repro';

measure({ name: 'settled', settle: true, count: Number(process.env.N ?? 1500) });
