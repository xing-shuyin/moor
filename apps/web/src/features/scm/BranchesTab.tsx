import { useState } from "react";
import type { ScmBranchInfo, ScmStatus, ScmSyncResult } from "@app/protocol";
import { api, errorText } from "../../api";
import { Dropdown } from "../../components/Dropdown";
import { Icon } from "../../components/Icon";
import type { ScmContext } from "./context";

export interface BranchesTabProps {
	ctx: ScmContext;
	status: ScmStatus;
	branchInfos: ScmBranchInfo[];
	remoteBranches: string[];
	/** Called after an operation that may leave conflicts (merge / rebase) so the shell can refresh. */
	onOperationResult: (output: string) => void;
}

export function BranchesTab({ ctx, status, branchInfos, remoteBranches, onOperationResult }: BranchesTabProps) {
	const { workspaceId, notify, busy, post, runAction, refresh } = ctx;
	const [newBranch, setNewBranch] = useState("");

	const createBranch = () => {
		const name = newBranch.trim();
		if (!name) return;
		void runAction("branch", "创建分支", async () => {
			const res = await post("branch", { branch: name });
			setNewBranch("");
			return res;
		});
	};

	const mergeOrRebase = async (mode: "merge" | "rebase", target: string) => {
		ctx.setBusy?.(mode);
		try {
			const res = await api.post<ScmSyncResult>(`/api/workspaces/${workspaceId}/scm/${mode}`, { branch: target });
			onOperationResult(res.output || (res.status.operation ? "出现冲突，请解决后继续" : mode === "merge" ? "合并完成" : "Rebase 完成"));
			refresh();
		} catch (err) {
			notify(`${mode === "merge" ? "合并" : "Rebase"}失败：${errorText(err)}`, "error");
		} finally {
			ctx.setBusy?.(null);
		}
	};

	const renameBranch = (from: string) => {
		const to = window.prompt(`把分支 ${from} 重命名为：`, from);
		if (!to?.trim() || to.trim() === from) return;
		void runAction("branch-rename", "重命名分支", () => post("branch/rename", { from, to: to.trim() }));
	};

	const deleteBranch = async (branch: string, force = false) => {
		if (!force && !window.confirm(`删除本地分支 ${branch}？\n未合并的分支需要强制删除。`)) return;
		ctx.setBusy?.("branch-delete");
		try {
			await post("branch/delete", { branch, force });
			notify(`已删除分支 ${branch}`, "ok");
			refresh();
		} catch (err) {
			const text = errorText(err);
			if (!force && /not fully merged|未合并/i.test(text)) {
				if (window.confirm(`${text}\n\n仍要强制删除（git branch -D）？`)) {
					await deleteBranch(branch, true);
					return;
				}
			} else {
				notify(text, "error");
			}
		} finally {
			ctx.setBusy?.(null);
		}
	};

	const currentBranch = status.branch;
	const locals = new Set(branchInfos.map((b) => b.name));
	const remoteOnly = remoteBranches.filter((rb) => {
		const slash = rb.indexOf("/");
		return slash < 0 || !locals.has(rb.slice(slash + 1));
	});

	return (
		<div className="git-branches">
			<div className="git-branch-create">
				<input
					className="input"
					style={{ height: 28, fontSize: 12 }}
					value={newBranch}
					onChange={(e) => setNewBranch(e.target.value)}
					placeholder="新分支名（如 feature/login），从当前 HEAD 创建"
					onKeyDown={(e) => {
						if (e.key === "Enter") {
							e.preventDefault();
							createBranch();
						}
					}}
				/>
				<button type="button" className="btn sm primary" disabled={Boolean(busy) || !newBranch.trim()} onClick={createBranch}>
					<Icon name="plus" size={12} /> 创建并切换
				</button>
			</div>

			<div className="scm-section-head" style={{ padding: "10px 12px 4px" }}>
				<span>本地分支</span>
				<span className="badge">{branchInfos.length}</span>
			</div>
			<div className="git-branch-list">
				{branchInfos.map((branch) => (
					<div key={branch.name} className={`git-branch-row ${branch.current ? "current" : ""}`}>
						<span className={`git-branch-dot ${branch.current ? "on" : ""}`} aria-hidden="true" />
						<div className="git-branch-main">
							<div className="row" style={{ gap: 6, minWidth: 0 }}>
								<span className="mono git-branch-name" title={branch.name}>
									{branch.name}
								</span>
								{branch.current && <span className="badge accent">当前</span>}
								{typeof branch.ahead === "number" && branch.ahead > 0 && (
									<span className="badge green" data-tip="领先上游">
										↑{branch.ahead}
									</span>
								)}
								{typeof branch.behind === "number" && branch.behind > 0 && (
									<span className="badge amber" data-tip="落后上游">
										↓{branch.behind}
									</span>
								)}
							</div>
							<div className="git-branch-sub">
								{branch.upstream ? <span className="mono">{branch.upstream}</span> : <span className="faint">无上游</span>}
								{branch.subject && (
									<>
										<span className="faint"> · </span>
										<span className="git-branch-subject" title={branch.subject}>
											{branch.subject}
										</span>
									</>
								)}
								{branch.date && <span className="faint"> · {branch.date}</span>}
							</div>
						</div>
						{!branch.current && (
							<button
								type="button"
								className="btn sm ghost"
								disabled={Boolean(busy) || Boolean(status.operation)}
								onClick={() => void runAction("checkout", "切换分支", () => post("checkout", { branch: branch.name }))}
							>
								切换
							</button>
						)}
						{!branch.current && (
							<button
								type="button"
								className="btn sm ghost"
								data-tip={`把 ${branch.name} 合并到当前分支 ${currentBranch}`}
								disabled={Boolean(busy) || Boolean(status.operation)}
								onClick={() => void mergeOrRebase("merge", branch.name)}
							>
								合并到当前
							</button>
						)}
						<Dropdown
							variant="icon"
							align="right"
							direction="down"
							title="分支操作"
							className="icon-btn sm"
							trigger={<Icon name="more" size={13} />}
						>
							{(close) => (
								<>
									{!branch.current && (
										<button
											type="button"
											className="dropdown-item"
											disabled={Boolean(busy) || Boolean(status.operation)}
											onClick={() => {
												close();
												void mergeOrRebase("rebase", branch.name);
											}}
										>
											<span className="di-main">将当前分支变基到此分支</span>
											<span className="di-sub">git rebase {branch.name}</span>
										</button>
									)}
									<button
										type="button"
										className="dropdown-item"
										disabled={Boolean(busy)}
										onClick={() => {
											close();
											renameBranch(branch.name);
										}}
									>
										<span className="di-main">重命名…</span>
									</button>
									{!branch.current && (
										<button
											type="button"
											className="dropdown-item"
											disabled={Boolean(busy)}
											onClick={() => {
												close();
												void deleteBranch(branch.name);
											}}
										>
											<span className="di-main danger-text">删除分支…</span>
										</button>
									)}
								</>
							)}
						</Dropdown>
					</div>
				))}
				{branchInfos.length === 0 && <div className="scm-empty">没有本地分支</div>}
			</div>

			<div className="scm-section-head" style={{ padding: "14px 12px 4px" }}>
				<span>远程分支</span>
				<span className="badge">{remoteOnly.length}</span>
			</div>
			<div className="git-branch-list">
				{remoteOnly.map((rb) => (
					<div key={rb} className="git-branch-row">
						<span className="git-branch-dot remote" aria-hidden="true" />
						<div className="git-branch-main">
							<span className="mono git-branch-name">{rb}</span>
						</div>
						<button
							type="button"
							className="btn sm ghost"
							disabled={Boolean(busy) || Boolean(status.operation)}
							data-tip="检出并建立本地跟踪分支"
							onClick={() => void runAction("checkout-remote", "检出远程分支", () => post("checkout-remote", { branch: rb }))}
						>
							检出
						</button>
					</div>
				))}
				{remoteOnly.length === 0 && <div className="scm-empty">没有待检出的远程分支（Fetch 后更新）</div>}
			</div>
		</div>
	);
}
