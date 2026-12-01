"use client";

import { Plus } from "lucide-react";
import { useRef, useState, type FormEvent, type ReactElement } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { CATEGORIES, CONDITIONS, LIMITS, type Category, type Condition } from "@/convex/lib/domain";
import { useConvexAction } from "@/hooks/use-convex-action";
import { categoryLabel, conditionLabel } from "@/lib/format";

type ToolValues = { name: string; category: Category; condition: Condition; description: string };

const EMPTY: ToolValues = { name: "", category: "power_tools", condition: "good", description: "" };

/** Create (no `tool`) or edit (with `tool`). Limits mirror the server's, which is what enforces them. */
export function ToolFormDialog({
  tool,
  trigger,
}: {
  tool?: ToolValues & { _id: Id<"tools"> };
  trigger?: ReactElement;
}) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<ToolValues>(EMPTY);
  const create = useConvexAction(api.tools.create);
  const update = useConvexAction(api.tools.update);
  const pending = create.pending || update.pending;
  // Each opening is a session; a save only closes the session that started it.
  const session = useRef(0);

  function onOpenChange(next: boolean) {
    // Closing is always allowed (even mid-save, e.g. offline): the save still
    // completes, and its toast says so.
    if (next) {
      session.current += 1;
      setValues(
        tool
          ? { name: tool.name, category: tool.category, condition: tool.condition, description: tool.description }
          : EMPTY,
      );
    }
    setOpen(next);
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const startedIn = session.current;
    const ok = tool
      ? await update.execute({ toolId: tool._id, ...values }, "Listing updated")
      : await create.execute(values, `${values.name.trim()} is now listed`);
    if (ok && session.current === startedIn) setOpen(false);
  }

  const set = <K extends keyof ToolValues>(key: K, value: ToolValues[K]) =>
    setValues((v) => ({ ...v, [key]: value }));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger
        render={
          trigger ?? (
            <Button>
              <Plus /> List a tool
            </Button>
          )
        }
      />
      <DialogContent className="sm:max-w-md">
        <form onSubmit={onSubmit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{tool ? "Edit listing" : "List a tool"}</DialogTitle>
            <DialogDescription>
              Neighbors see the name, category, condition and description, plus your first name.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-1.5">
            <Label htmlFor="tool-name">Name</Label>
            <Input
              id="tool-name"
              required
              autoFocus
              minLength={LIMITS.toolNameMin}
              maxLength={LIMITS.toolNameMax}
              placeholder="Cordless drill"
              value={values.name}
              onChange={(e) => set("name", e.target.value)}
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="tool-category">Category</Label>
              <NativeSelect
                id="tool-category"
                value={values.category}
                onChange={(e) => set("category", e.target.value as Category)}
              >
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {categoryLabel(c)}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="tool-condition">Condition</Label>
              <NativeSelect
                id="tool-condition"
                value={values.condition}
                onChange={(e) => set("condition", e.target.value as Condition)}
              >
                {CONDITIONS.map((c) => (
                  <option key={c} value={c}>
                    {conditionLabel(c)}
                  </option>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="tool-description">Short description</Label>
            <Textarea
              id="tool-description"
              required
              rows={3}
              maxLength={LIMITS.descriptionMax}
              placeholder="18V, two batteries and a charger. Pick up on Elm St."
              value={values.description}
              onChange={(e) => set("description", e.target.value)}
            />
            <p className="text-right text-xs text-muted-foreground">
              {values.description.length}/{LIMITS.descriptionMax}
            </p>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? "Saving…" : tool ? "Save changes" : "List tool"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
