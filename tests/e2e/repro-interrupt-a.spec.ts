import { measure } from './support/stall-repro';

measure({ name: 'interrupt-crash', crash: true, count: Number(process.env.N ?? 1500) });
