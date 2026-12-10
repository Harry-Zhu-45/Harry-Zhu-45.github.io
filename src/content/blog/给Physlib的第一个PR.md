---
"title": "第一个 Physlib PR：补上二能级体系的能量方差"
"slug": "给Physlib的第一个PR"
"description": "和 GPT 聊出选题、让 Grok 在 fork 里写完代码，自己逐行看懂 Lean 证明并用自己的话写清楚改动后，给 Physlib 提的第一个 PR 合进了 master。"
"pubDate": "2026-12-10T18:35:00+08:00"
"categories":
  - "物理"
"tags":
  - "统计力学"
  - "Lean"
  - "Physlib"
  - "AI"
---

今天给 [leanprover-community/physlib](https://github.com/leanprover-community/physlib) 提的第一个 PR（[#2307](https://github.com/leanprover-community/physlib/pull/2307)）合进 `master` 了。

改动很小，只动了一个文件 [`Physlib/StatisticalMechanics/CanonicalEnsemble/TwoState.lean`](https://github.com/leanprover-community/physlib/blob/87c451b5c6eb265b02f342ac3e3ddc092c0b9191/Physlib/StatisticalMechanics/CanonicalEnsemble/TwoState.lean)，加了 24 行，补上二能级正则系综能量方差的闭式表达式：

$$
\operatorname{Var}(E) = \frac{(E_1 - E_0)^2}{4\cosh^2 x}, \qquad x = \frac{\beta (E_1 - E_0)}{2}.
$$

公式本身就是统计力学课本里的现成结论，算不上什么新东西，主要就是借一个边界足够小的问题，把给 Physlib 挑题、用工具写 Lean 证明、自己逐行看懂再提 PR 合并的整套流程走通一遍。

## 怎么挑中这个问题的

之前一直想试着给 Physlib 交点东西，但我自己的 Lean 经验很有限，面对这么大一个仓库，一开始并不知道能做哪一块，就先和 GPT 讨论了一下：看看有哪些模块跟我平时接触的统计物理比较近，同时规模又小到适合第一次贡献。

先翻了一遍仓库里统计力学部分的现有代码，发现基础框架已经搭得挺齐了。一般性的有限状态正则系综 [`Finite.lean`](https://github.com/leanprover-community/physlib/blob/87c451b5c6eb265b02f342ac3e3ddc092c0b9191/Physlib/StatisticalMechanics/CanonicalEnsemble/Finite.lean) 里已经证好了能量方差的求和公式 `energyVariance_of_fintype`，也证好了涨落耗散关系 $C_V = \operatorname{Var}(E)/(k_B T^2)$；具体到 [`TwoState.lean`](https://github.com/leanprover-community/physlib/blob/87c451b5c6eb265b02f342ac3e3ddc092c0b9191/Physlib/StatisticalMechanics/CanonicalEnsemble/TwoState.lean)，二能级体系 `twoState E₀ E₁` 的配分函数、两态概率、平均能量、熵和 Helmholtz 自由能也都已经在了。

看了一圈，刚好缺一个 `twoState_energyVariance_eq`。模型现成，前置引理现成，只需要把有限求和特化到两个能级、再做几步双曲函数化简，正好适合单独切成一个小 PR。

## 让 Grok 改仓库，自己再逐行啃明白

定好目标之后，我直接让 Grok 操作我 fork 出来的 GitHub 仓库去写修改（所以 PR 里的 commit 也留着 `Co-authored-by: Grok 4.7`）。

代码写出来之后我没有直接交，而是把整个 diff 逐行看了一遍，顺便把这里面用到的 Lean 语法、证明 tactic 的原理以及每一步在干嘛都弄清楚，再用自己的话整理出 PR 描述和 docstring，确认没问题才交上去。

最后合进去的就是下面这 24 行：

```lean
/-- The energy variance of the two-state canonical ensemble in closed form.

Since `β kB 0 = 0`, at `T = 0` the right-hand side is `(E₁ - E₀) ^ 2 / 4`,
the same value as in the infinite-temperature limit. -/
lemma twoState_energyVariance_eq (E₀ E₁ : ℝ) (T : Temperature) :
    (twoState E₀ E₁).energyVariance kB T =
    (E₁ - E₀) ^ 2 / (4 * Real.cosh (β kB T * (E₁ - E₀) / 2) ^ 2) := by
  rw [energyVariance_of_fintype]
  simp only [Fin.sum_univ_two, twoState_energy_fst, twoState_energy_snd,
    twoState_probability_fst, twoState_probability_snd, twoState_meanEnergy_eq]
  set x := β kB T * (E₁ - E₀) / 2
  have hcosh : Real.cosh x ≠ 0 := (Real.cosh_pos x).ne'
  have hcoshSq : 1 - Real.tanh x ^ 2 = 1 / Real.cosh x ^ 2 := by
    rw [Real.tanh_eq_sinh_div_cosh, div_pow]
    field_simp [hcosh]
    exact Real.cosh_sq_sub_sinh_sq x
  have hRHS : (E₁ - E₀) ^ 2 / (4 * Real.cosh x ^ 2) =
      (E₁ - E₀) ^ 2 / 4 * (1 - Real.tanh x ^ 2) := by
    rw [hcoshSq]
    field_simp [hcosh]
  rw [hRHS]
  field_simp
  ring
```

看代码的时候先注意到一个容易看岔的记法：`β kB T` 刚看很容易当成 $\beta \cdot k_B \cdot T$ 连乘，其实在 Lean 里它是函数调用——`β` 接收玻尔兹曼常数 `kB` 和温度 `T`，返回逆温度 $\frac{1}{k_B T}$。

把 `by` 后面的证明逐行拆开看，其实就是把纸面推导翻译成一步步等式变形：

- `rw [energyVariance_of_fintype]`：用有限状态方差的已有引理把左边改写（rewrite）成求和形式 $\operatorname{Var}(E) = \sum_i E_i^2 p_i - \left(\sum_i E_i p_i\right)^2$。
- `simp only [...]`：只按括号里列出的引理做化简。`Fin.sum_univ_two` 把对 `Fin 2` 的求和展开成两项，再把两态各自的能量 `twoState_energy_fst` / `twoState_energy_snd`、状态概率（`twoState_probability_fst` / `twoState_probability_snd`，已经写成 $\frac{1}{2}(1 \pm \tanh x)$）以及平均能量 `twoState_meanEnergy_eq` 全部代进去，左边就只剩下由 $E_0, E_1$ 和 $\tanh x$ 构成的表达式。
- `set x := β kB T * (E₁ - E₀) / 2`：给反复出现的这一坨起个局部别名 `x`，后面写起来短一点。
- `have hcosh : Real.cosh x ≠ 0 := (Real.cosh_pos x).ne'`：在证明里临时立一条小引理，由 `Real.cosh_pos`（$\cosh x > 0$）推出 $\cosh x \neq 0$。手算时分母不为零一般默认跳过，但 Lean 里做分式通分必须显式给出非零证明。
- `have hcoshSq`：把 $\tanh x$ 展开成 $\sinh x / \cosh x$，用 `field_simp [hcosh]` 消掉分母后，目标就只剩 $\cosh^2 x - \sinh^2 x = 1$，直接拿 Mathlib 的 `Real.cosh_sq_sub_sinh_sq x` 接上，证出 $1 - \tanh^2 x = \frac{1}{\cosh^2 x}$。
- `have hRHS` 与 `rw [hRHS]`：利用上面这条恒等式，把等号右边改写成 $\frac{(E_1 - E_0)^2}{4}(1 - \tanh^2 x)$，跟左边统一成同一种双曲函数形式。
- `field_simp` 与 `ring`：最后两步很典型——`field_simp` 先清掉分母和分式结构，把目标变成纯粹的多项式等式，剩下的展开和同类项抵消就交给 `ring` 自动收尾。

## 零温约定

定理声明没有加 `T ≠ 0` 的额外前提，而是沿用了之前 [PR #1605](https://github.com/leanprover-community/physlib/pull/1605) 处理二能级熵 `twoState_entropy_eq` 时的做法：定理本身保持无条件成立，但在 docstring 里把 `T = 0` 的行为标清楚。

这是因为 Physlib 把逆温度定义成 `β kB T = 1 / (kB * T)`，而 Lean 的实数除法规定 `1 / 0 = 0`，所以代 `T = 0` 时会出现 `β kB 0 = 0`。放到这个公式右边，算出来就是

$$
\frac{(E_1 - E_0)^2}{4\cosh^2 0} = \frac{(E_1 - E_0)^2}{4}.
$$

这个值其实是高温极限（$\beta \to 0$，两态等概率分布）的结果，**不是**物理上 $T \to 0^+$ 时涨落归零的极限。只靠物理直觉很容易把 `T = 0` 默认成低温极限，所以在 docstring 里单独点一句提醒，免得后面引用的地方误用。

## 从提交到合并

PR 是在 12 月 9 日晚上 21:57（北京时间）提的，只改了上面这一个文件，自动打上了 `t-statistical-mechanics` 和 `small` 两个标签。

12 月 10 日下午 17:43 左右，维护者 `jstoobysmith` 给了 approve，并加进了 merge queue：

> Looks good to me! I've approved, and will add this to the merge queue.

因为仓库开了 merge queue，点完批准之后还要等队列里的检查全部重跑一遍，所以有十几分钟 PR 状态还是 `open`。等到 18:02 检查全过，PR 正式合进了 `master`（[`87c451b`](https://github.com/leanprover-community/physlib/commit/87c451b5c6eb265b02f342ac3e3ddc092c0b9191)）。

## 相关链接

- [leanprover-community/physlib](https://github.com/leanprover-community/physlib)
- [PR #2307：feat(StatisticalMechanics): add twoState_energyVariance_eq](https://github.com/leanprover-community/physlib/pull/2307)
- [`TwoState.lean`（合并提交版本）](https://github.com/leanprover-community/physlib/blob/87c451b5c6eb265b02f342ac3e3ddc092c0b9191/Physlib/StatisticalMechanics/CanonicalEnsemble/TwoState.lean)
- [PR #1605：twoState_entropy_eq（零温约定参考）](https://github.com/leanprover-community/physlib/pull/1605)
