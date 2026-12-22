import { measure } from './support/stall-repro';

measure({ name: 'drain-g', drain: true, count: Number(process.env.N ?? 1000) });
