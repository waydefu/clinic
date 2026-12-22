import { measure } from './support/stall-repro';

measure({ name: 'drain-c', drain: true, count: Number(process.env.N ?? 1000) });
