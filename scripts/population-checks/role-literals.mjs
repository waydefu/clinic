import ts from 'typescript';

// 角色字面量母體檢查：角色名稱只能定義在 packages/domain/src/roles.ts。
// 其他非測試來源裡每一個等於角色名稱的字串，都必須在
// role-literal-allowlist.json 登記「檔案、次數、理由」。次數只准減少：
// 實際多於登記 = 新增了散落的角色字面量；少於登記 = 請把登記的數字改小。
// 白名單不寫角色字串本身，以免白名單變成第二份角色定義。
//
// Limit: 只算值等於角色名稱的字串。不加引號的物件鍵（例如權限表的欄位）和拼接
// 出來的字串不算；那些鍵和一般欄位名稱同字，分不出來。把次數調高或新增一列
// 機器也擋不住，靠審查看 diff。

function countLiterals(path, content, roles) {
  const kind = path.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : /\.[mc]?ts$/.test(path)
      ? ts.ScriptKind.TS
      : ts.ScriptKind.JS;
  const sourceFile = ts.createSourceFile(
    path,
    content,
    ts.ScriptTarget.Latest,
    true,
    kind
  );
  const hits = [];
  const visit = (node) => {
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      roles.has(node.text)
    )
      hits.push(
        sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
          .line + 1
      );
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return hits;
}

/**
 * @param {{ files: {path: string, content: string}[],
 *   allowlist: {file: string, count: number, reason: string}[],
 *   roles: Iterable<string> }} input
 */
export function checkRoleLiterals({ files, allowlist, roles }) {
  const roleSet = new Set(roles);
  const violations = [];
  const listed = new Map(allowlist.map((entry) => [entry.file, entry]));
  let total = 0;
  const seen = new Set();

  for (const file of files) {
    const hits = countLiterals(file.path, file.content, roleSet);
    if (hits.length === 0) continue;
    total += hits.length;
    seen.add(file.path);
    const entry = listed.get(file.path);
    if (!entry)
      violations.push({
        at: `${file.path}:${hits[0]}`,
        rule: 'role-literal-unlisted',
        fix: `角色字串只能來自 packages/domain/src/roles.ts；請改成從 domain 匯入，或在 role-literal-allowlist.json 登記 ${file.path}（次數 ${hits.length}、附理由）。`
      });
    else if (hits.length > entry.count)
      violations.push({
        at: `${file.path}:${hits[0]}`,
        rule: 'role-literal-increased',
        fix: `角色字面量由登記的 ${entry.count} 處變成 ${hits.length} 處（行 ${hits.join(', ')}）；請改用 domain 的角色常數，白名單只准減少。`
      });
    else if (hits.length < entry.count)
      violations.push({
        at: 'scripts/population-checks/role-literal-allowlist.json',
        rule: 'role-literal-decreased',
        fix: `${file.path} 現在只剩 ${hits.length} 處，登記是 ${entry.count}；請把白名單的 count 改成 ${hits.length}。`
      });
  }

  for (const entry of allowlist) {
    if (!entry.reason?.trim())
      violations.push({
        at: 'scripts/population-checks/role-literal-allowlist.json',
        rule: 'missing-reason',
        fix: `${entry.file} 沒有寫理由。`
      });
    if (!seen.has(entry.file))
      violations.push({
        at: 'scripts/population-checks/role-literal-allowlist.json',
        rule: 'role-literal-decreased',
        fix: `${entry.file} 已沒有角色字面量（或檔案不在掃描範圍）；請刪除這一列。`
      });
  }

  return {
    violations,
    total,
    files: files.length,
    allowlisted: allowlist.length
  };
}
