-- Reverses 0103: no pins, saved folders or items, questions, answers, usage
-- counts or search misses, and no usage rollup.
DROP FUNCTION public.usage_rollup(interval);
--> statement-breakpoint
DROP TABLE public.answer;
--> statement-breakpoint
DROP FUNCTION public.answer_status();
--> statement-breakpoint
DROP TABLE public.question;
--> statement-breakpoint
DROP FUNCTION public.question_guard();
--> statement-breakpoint
DROP TABLE public.saved_item;
--> statement-breakpoint
DROP FUNCTION public.saved_item_guard();
--> statement-breakpoint
DROP TABLE public.saved_folder;
--> statement-breakpoint
DROP FUNCTION public.saved_folder_guard();
--> statement-breakpoint
DROP TABLE public.pin;
--> statement-breakpoint
DROP FUNCTION public.pin_guard();
--> statement-breakpoint
DROP TABLE public.usage_read;
--> statement-breakpoint
DROP TABLE public.usage_day;
--> statement-breakpoint
DROP TABLE public.usage_rollup_state;
--> statement-breakpoint
DROP TABLE public.search_miss;
