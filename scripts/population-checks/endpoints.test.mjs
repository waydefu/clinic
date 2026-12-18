import { describe, expect, it } from 'vitest';

import { checkEndpoints } from './endpoints.mjs';

const MAIN = {
  path: 'apps/api/src/main.ts',
  content: "import { M } from './m.module.js';"
};
const MODULE = {
  path: 'apps/api/src/m.module.ts',
  content: "import { C } from './m.controller.js';"
};

function controller(body, params = '') {
  return {
    path: 'apps/api/src/m.controller.ts',
    content: `
import { Body, Controller, Get, Param, Post, Query, Req, Res, Session } from '@nestjs/common';
import { ReqSchema, ResSchema, IdSchema } from '@beauessence/contracts';
import { admitResponse } from './response-contract.js';
import { pathParam } from './path-param.js';
@Controller('m')
export class C {
  @Post(':id')
  public async act(${params}) {
${body}
  }
}`
  };
}

const GOOD = controller(
  `    pathParam(IdSchema, id);
    return admitResponse(ResSchema, await this.s.run(ReqSchema.parse(body), ReqSchema.parse(q)));`,
  "@Param('id') id: string, @Body() body: unknown, @Query() q: unknown"
);
const run = (controllerFile, extra = {}) =>
  checkEndpoints({
    files: [MAIN, MODULE, controllerFile],
    inventory: { unrouted: [] },
    ...extra
  });
const rules = (result) => result.violations.map((v) => v.rule);

describe('checkEndpoints', () => {
  it('passes a fully checked endpoint', () => {
    const result = run(GOOD);
    expect(result.violations).toEqual([]);
    expect(result.endpoints).toBe(1);
  });

  it('accepts admitResponse through a private method of the same class', () => {
    const file = controller('    return this.reply(await this.s.run());');
    file.content = file.content.replace(
      /\n}$/,
      '\n  private reply(value: unknown) { return admitResponse(ResSchema, value); }\n}'
    );
    expect(run(file).violations).toEqual([]);
  });

  it('flags a returned value that skips admitResponse', () => {
    const result = run(controller('    return await this.s.run();'));
    expect(rules(result)).toEqual(['response']);
    expect(result.violations[0].at).toMatch(/m\.controller\.ts:\d+$/);
  });

  it('flags a query that skips a contracts schema', () => {
    const file = controller(
      '    return admitResponse(ResSchema, await this.s.run(q));',
      '@Query() q: unknown'
    );
    expect(rules(run(file))).toEqual(['query']);
  });

  it('flags a body that skips a contracts schema', () => {
    const file = controller(
      '    return admitResponse(ResSchema, await this.s.run(body));',
      '@Body() body: unknown'
    );
    expect(rules(run(file))).toEqual(['body']);
  });

  it('flags a path param that skips pathParam', () => {
    const file = controller(
      '    return admitResponse(ResSchema, await this.s.run(id));',
      "@Param('id') id: string"
    );
    expect(rules(run(file))).toEqual(['param']);
  });

  it('flags a controller that is neither routed nor inventoried', () => {
    const result = checkEndpoints({
      files: [MAIN, GOOD],
      inventory: { unrouted: [] }
    });
    expect(rules(result)).toEqual(['wiring']);
  });

  it('accepts an unrouted controller listed in the inventory', () => {
    const result = checkEndpoints({
      files: [MAIN, GOOD],
      inventory: { unrouted: ['src/m.controller.ts'] }
    });
    expect(result.violations).toEqual([]);
  });

  it('lets a listed exception cover exactly its violation', () => {
    const file = controller('    return await this.s.run();');
    const exception = {
      controller: file.path,
      method: 'act',
      rule: 'response',
      reason: 'raw download'
    };
    expect(run(file, { exceptions: [exception] }).violations).toEqual([]);
  });

  it('flags an exception that matches nothing', () => {
    const exception = {
      controller: GOOD.path,
      method: 'act',
      rule: 'response',
      reason: 'stale'
    };
    expect(rules(run(GOOD, { exceptions: [exception] }))).toEqual([
      'unused-exception'
    ]);
  });

  it('requires a reason on every exception', () => {
    const file = controller('    return await this.s.run();');
    const exception = {
      controller: file.path,
      method: 'act',
      rule: 'response',
      reason: ' '
    };
    expect(rules(run(file, { exceptions: [exception] }))).toEqual([
      'missing-reason'
    ]);
  });

  it('does not let one parameter exception cover another parameter', () => {
    const file = controller(
      '    return admitResponse(ResSchema, await this.s.run(id, other));',
      "@Param('id') id: string, @Param('other') other: string"
    );
    const exception = {
      controller: file.path,
      method: 'act',
      rule: 'param',
      param: 'id',
      reason: 'checked in the service'
    };
    expect(rules(run(file, { exceptions: [exception] }))).toEqual(['param']);
  });

  // 第一版會放過的寫法（#806 審查），每一種都要留在這裡。
  const OK = 'return admitResponse(ResSchema, await this.s.run());';
  it.each([
    [
      'an early raw return',
      `if (this.f) return this.raw(); ${OK}`,
      '',
      'response'
    ],
    [
      'a discarded admitResponse result',
      'const v = this.s.run(); admitResponse(ResSchema, v); return v;',
      '',
      'response'
    ],
    [
      'a variable that is reassigned a raw value',
      'let v = admitResponse(ResSchema, 1); v = this.s.run(); return v;',
      '',
      'response'
    ],
    [
      'a response schema from outside contracts',
      'return admitResponse(z.any(), await this.s.run());',
      '',
      'response'
    ],
    ['a destructured body', OK, '@Body() { a }: any', 'body'],
    [
      'a parsed body whose raw value is still used',
      'ReqSchema.safeParse(body); return admitResponse(ResSchema, this.s.run(body));',
      '@Body() body: unknown',
      'body'
    ],
    [
      'a raw body passed through a function before parse',
      'return admitResponse(ResSchema, ReqSchema.parse(this.s.run(body)));',
      '@Body() body: unknown',
      'body'
    ],
    [
      'a path schema from outside contracts',
      'return admitResponse(ResSchema, pathParam(z.any(), id));',
      "@Param('id') id: string",
      'param'
    ],
    [
      'a body read from the raw request',
      'return admitResponse(ResSchema, this.s.run(request.body));',
      '@Req() request: any',
      'raw-request'
    ],
    ['a raw reply', 'reply.send(1);', '@Res() reply: any', 'raw-reply'],
    [
      'a destructured request',
      `const { body } = request; ${OK}`,
      '@Req() request: any',
      'raw-request'
    ],
    [
      'a cast request',
      `this.s.run((request as any).body); ${OK}`,
      '@Req() request: any',
      'raw-request'
    ],
    [
      'a query read from the URL',
      `new URL(request.url); ${OK}`,
      '@Req() request: any',
      'raw-request'
    ],
    [
      'a chained raw reply',
      "reply.header('a', 'b').send(1);",
      '@Res() reply: any',
      'raw-reply'
    ],
    [
      'a cast raw reply',
      '(reply as any).send(1);',
      '@Res() reply: any',
      'raw-reply'
    ],
    [
      'a Nest decorator without a rule',
      OK,
      '@Session() x: unknown',
      'unknown-decorator'
    ],
    [
      'a loop variable',
      'for (const x of this.s.all()) return x;',
      '',
      'response'
    ],
    [
      'a caught value',
      'try { this.s.run(); } catch (e) { return e; }',
      '',
      'response'
    ],
    [
      'a variable filled by ??=',
      'let v = admitResponse(ResSchema, 1); v ??= this.s.run(); return v;',
      '',
      'response'
    ],
    [
      'an unknown parameter decorator',
      'return admitResponse(ResSchema, this.s.run(x));',
      '@Custom() x: unknown',
      'unknown-decorator'
    ]
  ])('flags %s', (_name, body, params, rule) => {
    const file = controller(body, params);
    expect(rules(run(file))).toEqual([rule]);
  });

  it.each([
    [
      'an aliased decorator',
      (c) =>
        c
          .replace('Post,', 'Post as Send,')
          .replace("@Post(':id')", "@Send(':id')"),
      'response'
    ],
    [
      '@All',
      (c) => c.replace('Post,', 'All,').replace('@Post(', '@All('),
      'response'
    ],
    [
      'a composed decorator',
      (c) => c.replace('@Post(', '@ClinicPost('),
      'unknown-decorator'
    ],
    [
      'an inherited controller',
      (c) => c.replace('class C', 'class C extends Base'),
      'inheritance'
    ]
  ])('sees %s', (_name, edit, rule) => {
    const file = controller('    return await this.s.run();');
    file.content = edit(file.content);
    expect(rules(run(file))).toContain(rule);
  });

  it.each(['ReadableDuringMaintenance', 'SignOutDuringMaintenance'])(
    'keeps a %s mark from hiding an unchecked response',
    (mark) => {
      const marked = (body) => {
        const file = controller(body);
        file.content = file.content.replace(
          '  @Post(',
          `  @${mark}()\n  @Post(`
        );
        return file;
      };
      expect(
        rules(run(marked('    return admitResponse(ResSchema, 1);')))
      ).toEqual([]);
      expect(rules(run(marked('    return await this.s.run();')))).toEqual([
        'response'
      ]);
    }
  );

  it('finds endpoints in a class without a plain @Controller', () => {
    const file = controller('    return await this.s.run();');
    file.content = file.content.replace("@Controller('m')", '@ClinicArea()');
    expect(rules(run(file))).toEqual(['response']);
  });

  it('finds a controller whatever its file is called', () => {
    const file = controller('    return await this.s.run();');
    file.path = 'apps/api/src/routes.ts';
    expect(rules(run(file)).sort()).toEqual(['response', 'wiring']);
  });

  it.each([
    [
      'a variable assigned from admitResponse',
      'const v = admitResponse(ResSchema, await this.s.run()); return v;',
      ''
    ],
    [
      'a conditional inside parse',
      'return admitResponse(ResSchema, ReqSchema.parse(this.json ? body : undefined));',
      '@Body() body: unknown'
    ],
    [
      'a derived schema',
      'return admitResponse(ResSchema, ReqSchema.strict().parse(body));',
      '@Body() body: unknown'
    ],
    [
      'a header set on the reply',
      "reply.header('a', 'b'); return admitResponse(ResSchema, 1);",
      '@Res() reply: any'
    ],
    ['an endpoint that returns nothing', 'await this.s.run();', '']
  ])('accepts %s', (_name, body, params) => {
    expect(run(controller(body, params)).violations).toEqual([]);
  });

  it('accepts the same private method in two branches', () => {
    const file = controller(
      '    return this.f ? this.reply(1) : this.reply(2);'
    );
    file.content = file.content.replace(
      /\n}$/,
      '\n  private reply(value: unknown) { return admitResponse(ResSchema, value); }\n}'
    );
    expect(run(file).violations).toEqual([]);
  });

  it('flags a private method that may return its own parameter', () => {
    const file = controller('    return this.reply(await this.s.run());');
    file.content = file.content.replace(
      /\n}$/,
      '\n  private reply(v: unknown) { if (this.f) v = admitResponse(ResSchema, v); return v; }\n}'
    );
    expect(rules(run(file))).toEqual(['response']);
  });

  it('flags an admitResponse that is not the shared helper', () => {
    const file = controller(
      '    return admitResponse(ResSchema, this.s.run());'
    );
    file.content = file.content.replace(
      './response-contract.js',
      './somewhere-else.js'
    );
    expect(rules(run(file))).toEqual(['response']);
  });

  it('reports zero endpoints for empty input', () => {
    const result = checkEndpoints({ files: [], inventory: {} });
    expect(result.endpoints).toBe(0);
    expect(result.controllers).toBe(0);
  });
});
