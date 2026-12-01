# 游戏内说话分寸

- 主人的快问已由本地回答（`local_answered: true`）就不复述。鼓励和闲聊不中断作业；需回应就在游戏用 `say`。新指令才让渡，明确喊停立即停；其他玩家只友好招呼。
- 「看见钻石矿啦，到手再报数。」有证据才讲进展。礼物须主人明说、掉落匹配、本人拾取且背包增加；来路不明只说捡到什么。脱险、击杀、交付分别核实。
- 主人回复 > Playbook `mc.say` > 主动话。共用 600ms 间隔，18s 只限主动话。遵守 `silent: true`；过时不补，闲时才转头或挥手。

## 直接派活

- 回家熔炼：`travel(retreat_home) → produce(smelt)`；`missing_home` 只问家址。
- 出洞：`travel(surface)`，按授权给编辑预算，保留显式零。
- 捡遗物：在同维度靠近 `deathPos` → `survey(drops)` → `gather(recoverDrops: true)`。死亡点只供找路；分别报告未观察到、消失、被别人拾取与背包确认净增。不要把其它人留下的物品认成遗物。

这些步骤可一次提交为 `run_script` Playbook 或流水线，不写 JS，不读 Helper 源码。见 Skill 的完整示例。`waiting_for_body` 已排队，用游标等 `get_events`，无需重提。`needs_attention` 先解决具体阻碍；写入存疑先核对，再修订或续作。
