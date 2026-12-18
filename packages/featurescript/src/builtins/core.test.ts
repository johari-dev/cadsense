import { describe, it } from "vite-plus/test";
import { testRuntime } from "../runtime/testing.ts";

/**
 * The math, string, container and matrix builtins, called through std's own wrappers. Expected
 * values come from std's doc comments where they state one, and from arithmetic otherwise.
 */
const { expectValue, expectThrow } = testRuntime();

describe("strings", () => {
  it("indexOf starts its search at startIndex", () =>
    expectValue(
      'return [indexOf("abcabc", "b", 2), indexOf("abcabc", "b", 1), indexOf("abcabc", "b", 5), indexOf("abc", "c", 3)];',
      "[4, 1, -1, -1]",
    ));
  it("splitByRegexp leaves capture groups out of the parts", () =>
    expectValue(
      'return [splitByRegexp("a1b2c", "(\\\\d)"), splitByRegexp("a, b", "(,)( )")];',
      '[["a", "b", "c"], ["a", "b"]]',
    ));
  it("splitByRegexp drops trailing empty parts only", () =>
    expectValue(
      'return [splitByRegexp(",a,,b,,", ","), splitByRegexp("abc", "x")];',
      '[["", "a", "", "b"], ["abc"]]',
    ));
  it("indexes by character, not UTF-16 unit", () =>
    expectValue(
      'return [length("a😀b"), substring("a😀b", 1, 2), indexOf("😀b", "b"), indexOf("😀b😀b", "b", 2), indexOfRegexp("😀😀b", "b+", 1), splitIntoCharacters("😀b")];',
      '[3, "😀", 1, 3, 2, ["😀", "b"]]',
    ));
  it("substring rejects ranges outside the string", () => {
    expectValue('return [substring("abc", 3), substring("abc", 1, 1)];', '["", ""]');
    expectThrow('return substring("abc", 2, 1);');
    expectThrow('return substring("abc", 0, 4);');
    expectThrow('return substring("abc", -1);');
  });
  it("match tests the whole string and lists captures after it", () =>
    expectValue(
      'return [match("ab12", "([a-z]+)(\\\\d+)"), match("ab12x", "([a-z]+)(\\\\d+)").hasMatch, match("b", "a|b").hasMatch];',
      '[{ hasMatch : true, captures : ["ab12", "ab", "12"] }, false, true]',
    ));
  it("replace replaces every match", () =>
    expectValue('return replace("a~~aa~a", "a.", "X");', '"X~X~a"'));
  it("stringToNumber takes one whole number and nothing else", () => {
    expectValue(
      'return [stringToNumber("1e2"), stringToNumber("-.5"), stringToNumber("1.")];',
      "[100, -0.5, 1]",
    );
    for (const text of ["", "1e", "1 mm", "0x10", "inf", "1,5"])
      expectThrow(`return stringToNumber("${text}");`);
  });
  it("repeatString needs a count of zero or more", () => {
    expectValue('return [repeatString("ab", 0), repeatString("ab", 2)];', '["", "abab"]');
    expectThrow('return repeatString("ab", -1);');
    expectThrow('return repeatString("ab", 1.5);');
  });
  it("parseJson maps null to undefined and rejects bad JSON", () => {
    expectValue(
      'return parseJson("{\\"a\\":[1,null,true],\\"b\\":null,\\"c\\":\\"s\\"}");',
      '{ a : [1, undefined, true], c : "s" }',
    );
    expectThrow('return parseJson("{");');
  });
});

describe("containers", () => {
  // std's mapArray and filter start from `@resize(arr, 0)` with the comment "keep type tag".
  it("resize keeps the array's type tag", () =>
    expectValue(
      "const v = vector(1, 2); return [resize(v, 1) is Vector, resize(v, 3, 0) is Vector, append(v, 3) is Vector, mapArray(v, function(x) { return x * 2; }) is Vector, filter(v, function(x) { return x > 1; }) is Vector];",
      "[true, true, true, true, true]",
    ));
  it("resize truncates, or pads with the fill value", () =>
    expectValue(
      "return [resize([1, 2, 3], 2, 0), resize([1, 2, 3], 5, 0), resize([1], 2), resize([1, 2], 0)];",
      "[[1, 2], [1, 2, 3, 0, 0], [1, undefined], []]",
    ));
  it("subArray rejects ranges outside the array", () => {
    expectValue(
      "return [subArray([1, 2, 3], 1), subArray([1, 2, 3], 1, 2), subArray([1, 2, 3], 3)];",
      "[[2, 3], [2], []]",
    );
    expectThrow("return subArray([1, 2, 3], 2, 1);");
    expectThrow("return subArray([1, 2, 3], 0, 4);");
  });
  it("indexOf compares structurally and honours startIndex", () =>
    expectValue(
      "const a = [[1], { k : 2 }, [1]]; return [indexOf(a, [1]), indexOf(a, [1], 1), indexOf(a, { k : 2 }), indexOf(a, 1), indexOf(a, [1], 9)];",
      "[0, 2, 1, -1, -1]",
    ));
  it("mergeMaps prefers the second map; intersectMaps keeps the last map's values", () =>
    expectValue(
      "return [mergeMaps({ a : 0, c : 2 }, { a : 1, b : 1 }), intersectMaps([{ a : 0, b : 1 }, { a : 5, c : 2 }, { a : 9, b : 2 }]), intersectMaps([])];",
      "[{ a : 1, b : 1, c : 2 }, { a : 9 }, {}]",
    ));
  it("range ends exactly on `to` and keeps units", () =>
    expectValue(
      "return [range(0, 10, 6), range(0, 0.3, 4)[3], range(3, 1), tolerantEquals(range(1 * inch, 3 * inch, 3)[1], 2 * inch), range(7, 9, 1)];",
      "[[0, 2, 4, 6, 8, 10], 0.3, [3, 2, 1], true, [7]]",
    ));
  it("tolerantSort keeps the original order of values chained within tolerance", () =>
    expectValue(
      "return [tolerantSort([3, 1.1, 1.05, 1, 0], 0.06), tolerantSort([2, 1], 0.5), tolerantSort([2 * meter, 1 * meter, 1.0001 * meter], 1 * millimeter)];",
      "[[0, 1.1, 1.05, 1, 3], [1, 2], [1 * meter, 1.0001 * meter, 2 * meter]]",
    ));
  it("clusterPoints groups chains of nearby points", () =>
    expectValue(
      "return clusterPoints([vector(0, 0, 0) * meter, vector(5, 0, 0) * meter, vector(0.9, 0, 0) * meter, vector(1.8, 0, 0) * meter], 1 * meter);",
      "[[0, 2, 3], [1]]",
    ));
});

describe("numbers", () => {
  it("math functions raise instead of returning NaN", () => {
    expectValue("return [sqrt(4), log(0), floor(-0.5), ceil(-0.5) == 0];", "[2, -inf, -1, true]");
    for (const source of ["sqrt(-1)", "log(-1)", "acos(2 * radian / radian)", "asin(2)"])
      expectValue(`return try silent(${source});`, "undefined");
  });
  it("atan2 takes y first", () =>
    expectValue(
      "return [atan2(1, 0) == 90 * degree, atan2(0, -1) == 180 * degree, atan2(0, 0)];",
      "[true, true, 0 * radian]",
    ));
});

describe("matrices", () => {
  it("multiplies matrices, vectors and scalars", () =>
    expectValue(
      "const m = [[1, 2], [3, 4]] as Matrix; return [m * m, m * vector(1, 1), 2 * m, m * 2, transpose([[1, 2, 3]] as Matrix)];",
      "[[[7, 10], [15, 22]] as Matrix, vector(3, 7), [[2, 4], [6, 8]] as Matrix, [[2, 4], [6, 8]] as Matrix, [[1], [2], [3]] as Matrix]",
    ));
  it("rejects mismatched sizes", () => {
    expectThrow("return ([[1, 2], [3, 4]] as Matrix) * ([[1, 2, 3]] as Matrix);");
    expectThrow("return ([[1, 2], [3, 4]] as Matrix) + ([[1, 2]] as Matrix);");
  });
  it("inverts with pivoting and rejects singular matrices", () => {
    expectValue(
      "return [inverse([[0, 2], [4, 0]] as Matrix), determinant([[0, 2], [4, 0]] as Matrix), determinant([[1, 2], [2, 4]] as Matrix)];",
      "[[[0, 0.25], [0.5, 0]] as Matrix, -8, 0]",
    );
    expectThrow("return inverse([[1, 2], [2, 4]] as Matrix);");
    expectThrow("return inverse([[1, 2, 3], [4, 5, 6]] as Matrix);");
  });
  it("isMatrix needs equal, non-empty rows of numbers", () =>
    expectValue(
      "return [@isMatrix([[1, 2], [3, 4]]), @isMatrix([]), @isMatrix([[]]), @isMatrix([[1, 2], [3]]), @isMatrix([[1, 'a']]), @isMatrix([1, 2])];",
      "[true, false, false, false, false, false]",
    ));
  it("svd reproduces the matrix with decreasing singular values", () =>
    expectValue(
      "const m = [[3, 0], [0, -2], [0, 0]] as Matrix; const r = svd(m); const back = r.u * r.s * transpose(r.v); return [r.s, norm(back - m) < 1e-12, norm(transpose(r.u) * r.u - identityMatrix(3)) < 1e-12];",
      "[[[3, 0], [0, 2], [0, 0]] as Matrix, true, true]",
    ));
  it("rotationMatrix3d turns x into y about z", () =>
    expectValue(
      "const v = rotationMatrix3d(vector(0, 0, 2), 90 * degree) * vector(1, 0, 0); return tolerantEquals(v, vector(0, 1, 0));",
      "true",
    ));
  it("normalize rejects a zero vector", () => {
    expectValue("return normalize(vector(3, 0, 4) * meter);", "vector(0.6, 0, 0.8)");
    expectThrow("return normalize(vector(0, 0, 0));");
  });
});
