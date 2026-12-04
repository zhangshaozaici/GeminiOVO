import { CONNECTION_STATES as C, ERROR_CODES as E, ContractError, searchSurvivalKnowledge } from '../contracts/index.js';
import { resolveWorldKey } from './memory-store.js';
import { classifyOwnerOrder } from './owner-chat.js';
import { bad } from './receipt-projector.js';
import type { DaemonHost } from './daemon-host.js';

export const memoryToolHandlerMethods = {
  _activeWorldKey(this: DaemonHost, profile: any = this.profile, explicit: string | null = null): string {
    if (typeof explicit==='string' && explicit.trim()) return explicit.trim();
    const prof=typeof profile==='string' && profile.trim() ? profile.trim() : 'local';
    const meta=this._getProfileMeta(prof);
    return resolveWorldKey({
      profile:prof,
      host:meta?.host ?? '127.0.0.1',
      port:meta?.port ?? 'auto-lan',
      worldKey:meta?.worldKey ?? null,
    });
  },
  _handleContainerObserved(this: DaemonHost, pkt: Record<string, any> = {}): void {
    if (this._closed || this.disconnecting) return;
    if (pkt.epoch !== undefined && pkt.epoch !== this.epoch) return;
    const pos = pkt.canonicalPos ?? pkt.pos;
    if (!pos) return;
    const worldKey = this._activeWorldKey();
    const dimension = pkt.dimension ?? this._safeBodyDimension() ?? 'overworld';
    const snapshotArgs = {
      worldKey,
      dimension,
      pos,
      partnerPos: pkt.partnerPos ?? null,
      title: pkt.title ?? null,
      containerType: pkt.containerType ?? null,
      slots: Array.isArray(pkt.slots) ? pkt.slots : [],
      updatedAt: pkt.updatedAt ?? Date.now(),
      stale: Boolean(pkt.stale),
    };
    Promise.resolve(this.memoryStore.loadWorld(worldKey))
      .then(() => {
        if (this._closed) return;
        this.memoryStore.syncContainerSnapshot(snapshotArgs);
      })
      .catch((err: any) => {
        console.error('[memory] container_observed persistence failed:', err?.message ?? err);
      });
  },
  _syncLiveContainersToMemory(this: DaemonHost, worldKey: string = this._activeWorldKey()): void {
    const cm=this.body?.containerMemory ?? this.body?.driver?.containerMemory;
    if (!cm || typeof cm.query!=='function') return;
    try {
      const records=cm.query({ radius:1e6, includeStale:true });
      for (const rec of Array.isArray(records) ? records : []) {
        this.memoryStore.syncContainerSnapshot({
          worldKey,
          dimension:rec.dimension ?? this._safeBodyDimension() ?? 'overworld',
          pos:rec.canonicalPos,
          partnerPos:rec.partnerPos ?? null,
          title:rec.title ?? null,
          containerType:rec.containerType ?? null,
          slots:rec.slots ?? [],
          updatedAt:rec.updatedAt,
          stale:Boolean(rec.stale),
        });
      }
    } catch (err: any) {
      console.error('[memory] live container sync failed:', err?.message ?? err);
    }
  },
  _hasPendingOwnerDirective(this: DaemonHost, clientAckSeq = 0): boolean {
    const controllerAck = this.controller ? (this.processedAfter?.get?.(this.controller) ?? 0) : 0;
    const ackSeq = Math.max(Number.isFinite(clientAckSeq) ? clientAckSeq : 0, controllerAck);
    return this.events.rows.some(({ event }: { event: any })=>{
      if (event.type!=='query' || event.seq<=ackSeq || this._repliedQuerySeqs.has(event.seq)) return false;
      const order=event.owner_intent ?? classifyOwnerOrder(event.text);
      return order==='stop' || (order==='directive' && event.local_answered!==true);
    });
  },
  _checkProjectWait(this: DaemonHost, chatEvent: any = null): any {
    if (this._closed || this.disconnecting) return null;
    let snapshot=null;
    if (this.state===C.READY) {
      try { snapshot=this.body.snapshot?.() ?? null; } catch {}
    }
    return this.projectManager.evaluateWait({
      worldKey:this._activeWorldKey(),
      snapshot,
      chatEvent,
      hasPendingOwnerDirective:this._hasPendingOwnerDirective(),
    });
  },
  async _handleMemoryCall(this: DaemonHost, args: Record<string, any> = {}): Promise<any> {
    const profile=typeof args.profile==='string' && args.profile.trim()
      ? args.profile.trim()
      : (this.profile ?? 'local');
    const worldKey=this._activeWorldKey(profile, args.world_key ?? null);
    const { action }=args;
    if (action==='knowledge_search') {
      await this.memoryStore.loadCharacter(profile);
      const charMem=this.memoryStore.getCharacterSync(profile);
      const forgotten=new Set<string>(charMem?.forgottenIds ?? []);
      const limit=Math.max(1, Math.min(20, Number.isSafeInteger(args.limit) ? args.limit : 5));
      const cleanQuery=String(args.query ?? '').trim().toLowerCase();
      const tagSet=Array.isArray(args.tags)
        ? new Set<string>(args.tags.map((t: any)=>String(t ?? '').trim().toLowerCase()).filter(Boolean))
        : null;
      const lessonHits: any[]=[];
      for (const l of Array.isArray(charMem?.lessons) ? charMem.lessons : []) {
        if (!l?.id || forgotten.has(l.id)) continue;
        const textLower=String(l.text ?? '').toLowerCase();
        const tagsLower=Array.isArray(l.tags) ? l.tags.map((t: any)=>String(t).toLowerCase()) : [];
        if (tagSet && tagSet.size>0 && !tagsLower.some((t: any)=>tagSet.has(t))) continue;
        let score=cleanQuery ? 0 : 1;
        if (cleanQuery) {
          if (l.id.toLowerCase().includes(cleanQuery)) score+=12;
          if (textLower.includes(cleanQuery)) score+=10;
          if (tagsLower.some((t: any)=>t.includes(cleanQuery))) score+=8;
        }
        if (score>0) {
          lessonHits.push({
            id:l.id,
            category:'lesson',
            source:'character_lesson',
            title:l.kind || 'lesson',
            summary:l.text,
            tips:[l.text],
            tags:[...(l.tags ?? [])],
            score:score+100,
          });
        }
      }
      lessonHits.sort((a,b)=>b.score-a.score || a.id.localeCompare(b.id));
      const base=searchSurvivalKnowledge({
        query:args.query ?? '',
        category:args.category ?? null,
        tags:args.tags ?? null,
        limit:20,
      });
      const filteredCards=base.results.filter((c)=>!forgotten.has(c.id));
      const merged=[...lessonHits, ...filteredCards].slice(0, limit);
      return {
        ...base,
        matched:lessonHits.length + filteredCards.length,
        lessons_matched:lessonHits.length,
        results:merged,
      };
    }
    await this.memoryStore.load({ worldKey, profile });
    const liveDim=this._safeBodyDimension();
    if (action==='world_get') {
      if (this.state===C.READY) this._syncLiveContainersToMemory(worldKey);
      return this.memoryStore.worldGet({ worldKey, dimension:args.dimension ?? liveDim });
    }
    if (action==='recall') {
      if (this.state===C.READY) this._syncLiveContainersToMemory(worldKey);
      return this.memoryStore.recall({
        worldKey,
        profile,
        scope:args.scope ?? 'all',
        query:args.query ?? '',
        kind:args.kind ?? null,
        dimension:args.dimension ?? null,
        limit:args.limit ?? 20,
      });
    }
    if (action==='remember') {
      return this.memoryStore.remember({
        worldKey,
        profile,
        scope:args.scope ?? 'character',
        id:args.id ?? args.key ?? null,
        kind:args.kind ?? 'note',
        text:args.text,
        tags:args.tags ?? [],
        dimension:args.dimension ?? liveDim,
        pos:args.pos ?? null,
        meta:args.meta ?? null,
      });
    }
    if (action==='forget') {
      return this.memoryStore.forget({
        worldKey,
        profile,
        id:args.id ?? args.key,
        scope:args.scope ?? 'all',
      });
    }
    if (action==='mark_landmark') {
      const res=this.memoryStore.markLandmark({
        worldKey,
        id:args.id ?? args.key,
        label:args.label,
        kind:args.kind ?? 'landmark',
        pos:args.pos,
        dimension:args.dimension ?? liveDim ?? 'overworld',
        meta:args.meta ?? null,
      });
      if (this.profile && (args.kind==='home' || args.id==='home' || args.key==='home')) {
        this._syncProfileAnchorsAndPolicy(this.profile);
      }
      return res;
    }
    if (action==='project_set') {
      return this.projectManager.setProject({
        worldKey,
        intent:args.intent ?? '',
        reason:args.reason ?? '',
        milestones:args.milestones,
        clear:args.clear===true,
      });
    }
    if (action==='project_status') {
      const snapshot=this.state===C.READY ? (()=>{ try { return this.body.snapshot?.(); } catch { return null; } })() : null;
      return this.projectManager.getStatus({ worldKey, snapshot });
    }
    if (action==='set_wait') {
      const snapshot=this.state===C.READY ? (()=>{ try { return this.body.snapshot?.(); } catch { return null; } })() : null;
      const updated=this.projectManager.setWait({
        worldKey,
        wait:args.wait ?? null,
        clear:args.clear===true,
        snapshot,
      });
      this._checkProjectWait();
      return updated;
    }
    if (action==='commitments') {
      const op=args.op ?? 'list';
      if (op==='list') {
        return { worldKey, commitments:this.memoryStore.listCommitments(worldKey,{ player:args.player ?? null }) };
      }
      if (op==='add') {
        return this.memoryStore.addCommitment(worldKey,{
          id:args.id ?? null,
          player:args.player,
          role:args.role ?? 'owner',
          kind:args.kind ?? 'deliver',
          item:args.item ?? null,
          count:args.count ?? 1,
          note:args.text ?? args.reason ?? '',
          targetPos:args.pos ?? null,
          dimension:args.dimension ?? (args.pos ? (liveDim ?? 'overworld') : null),
          containerKey:args.containerKey ?? null,
        });
      }
      if (op==='fulfill') {
        return this.memoryStore.fulfillCommitment(worldKey,args.id,args.evidence);
      }
      if (op==='cancel') {
        return this.memoryStore.cancelCommitment(worldKey,args.id,args.reason ?? 'cancelled');
      }
      bad('Unknown commitments op.');
    }
    bad('Unknown memory action.');
  }
};
