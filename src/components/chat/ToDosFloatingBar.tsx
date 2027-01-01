import React, { useState, useMemo } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { ListTodo, CheckCircle2, Circle, ChevronUp, CheckSquare } from 'lucide-react';
import { useAppStore } from '../../store';
import { popoverMotion } from '../../lib/motion';
import styles from './ToDosFloatingBar.module.css';

export interface TaskItem {
  id: string;
  title: string;
  completed: boolean;
}

export function ToDosFloatingBar(): JSX.Element | null {
  const [isOpen, setIsOpen] = useState(false);
  const reduced = useReducedMotion();
  const getActiveBranchMessages = useAppStore((s) => s.getActiveBranchMessages);
  const plan = useAppStore((s) => s.plan);
  const messages = getActiveBranchMessages();

  // The plan is the contract; the tool-call scrape below only exists so a
  // conversation recorded before the plan tool existed still shows its tasks.
  const tasks: TaskItem[] = useMemo(() => {
    if (plan.length > 0) {
      return plan.map((step) => ({
        id: step.id,
        title: step.title,
        completed: step.status === 'done',
      }));
    }

    const list: TaskItem[] = [];
    const seenIds = new Set<string>();

    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (!msg.toolCalls) continue;
      for (const tc of msg.toolCalls) {
        const name = tc.toolName.toLowerCase();
        if (name.includes('todo') || name.includes('task')) {
          const rawTasks = (tc.arguments.tasks as Array<{ id?: string; title?: string; text?: string; completed?: boolean; done?: boolean }>) || [];
          for (let j = 0; j < rawTasks.length; j++) {
            const t = rawTasks[j];
            const id = t.id || `task-${j}-${t.title || t.text}`;
            if (!seenIds.has(id)) {
              seenIds.add(id);
              list.push({
                id,
                title: t.title || t.text || `Task ${j + 1}`,
                completed: Boolean(t.completed || t.done),
              });
            }
          }
        }
      }
      if (list.length > 0) break; // Use most recent task list state
    }

    return list;
  }, [plan, messages]);

  if (tasks.length === 0) {
    return null;
  }

  const completedCount = tasks.filter((t) => t.completed).length;
  const progressPercent = Math.round((completedCount / tasks.length) * 100);

  return (
    <div className={styles.container}>
      <button
        type="button"
        className={styles.barButton}
        onClick={() => setIsOpen((prev) => !prev)}
        aria-expanded={isOpen}
        title="View To-Dos Progress"
      >
        <span className={styles.iconWrap}>
          <ListTodo size={14} />
        </span>
        <span className={styles.label}>To-dos</span>
        <span className={styles.countText}>{completedCount}/{tasks.length} completed</span>
        <span className={styles.chevronWrap} data-open={isOpen}>
          <ChevronUp size={14} />
        </span>
      </button>

      <AnimatePresence>
        {isOpen && (
          <motion.div
            className={styles.popover}
            style={{ transformOrigin: 'bottom center' }}
            initial={reduced ? { opacity: 0 } : popoverMotion(6).initial}
            animate={popoverMotion(6).animate}
            exit={reduced ? { opacity: 0, transition: { duration: 0.1 } } : popoverMotion(6).exit}
          >
            <div className={styles.popoverHeader}>
              <div className={styles.headerTitle}>
                <CheckSquare size={14} className={styles.headerIcon} />
                <span>Agent Task Checklist</span>
              </div>
              <span className={styles.progressPercent}>{progressPercent}%</span>
            </div>

            <div className={styles.progressBarTrack}>
              <div
                className={styles.progressBarFill}
                style={{ width: `${progressPercent}%` }}
              />
            </div>

            <div className={styles.taskList}>
              {tasks.map((task) => (
                <div key={task.id} className={styles.taskItem} data-completed={task.completed}>
                  {task.completed ? (
                    <CheckCircle2 size={14} className={styles.checkDone} />
                  ) : (
                    <Circle size={14} className={styles.checkPending} />
                  )}
                  <span className={styles.taskTitle}>{task.title}</span>
                </div>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
