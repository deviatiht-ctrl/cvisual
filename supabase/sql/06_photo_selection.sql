-- 06_photo_selection.sql
-- Client Photo Proofing & Selection Galleries (metadata only; heavy originals stay on local laptop bridge)

CREATE TABLE IF NOT EXISTS public.cvisual_photo_galleries (
    id bigserial PRIMARY KEY,
    access_code text NOT NULL UNIQUE,
    client_name text NOT NULL,
    shoot_title text NOT NULL,
    max_selections integer NOT NULL DEFAULT 15 CHECK (max_selections > 0),
    bridge_url text DEFAULT '',
    folder_name text DEFAULT '',
    status text NOT NULL DEFAULT 'selecting' CHECK (status IN ('selecting', 'submitted', 'ready')),
    download_enabled boolean NOT NULL DEFAULT false,
    notes text DEFAULT '',
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.cvisual_photo_selections (
    id bigserial PRIMARY KEY,
    gallery_id bigint NOT NULL REFERENCES public.cvisual_photo_galleries(id) ON DELETE CASCADE,
    filename text NOT NULL,
    client_note text DEFAULT '',
    selected_at timestamptz DEFAULT now(),
    UNIQUE (gallery_id, filename)
);

CREATE OR REPLACE FUNCTION public.enforce_photo_selection_quota()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    v_max integer;
    v_count integer;
    v_status text;
BEGIN
    SELECT max_selections, status INTO v_max, v_status
    FROM public.cvisual_photo_galleries
    WHERE id = NEW.gallery_id;

    IF v_max IS NULL THEN
        RAISE EXCEPTION 'Galerie introuvable';
    END IF;

    IF v_status = 'ready' THEN
        RAISE EXCEPTION 'La sélection est verrouillée car les photos finales sont prêtes';
    END IF;

    SELECT COUNT(*) INTO v_count
    FROM public.cvisual_photo_selections
    WHERE gallery_id = NEW.gallery_id;

    IF v_count >= v_max THEN
        RAISE EXCEPTION 'Limite atteinte: maximum % photos autorisées pour ce forfait', v_max;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_photo_selection_quota ON public.cvisual_photo_selections;
CREATE TRIGGER trg_enforce_photo_selection_quota
BEFORE INSERT ON public.cvisual_photo_selections
FOR EACH ROW EXECUTE FUNCTION public.enforce_photo_selection_quota();

CREATE OR REPLACE FUNCTION public.submit_photo_selection(p_access_code text)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_id bigint;
    v_count integer;
BEGIN
    SELECT id INTO v_id
    FROM public.cvisual_photo_galleries
    WHERE upper(access_code) = upper(trim(p_access_code));

    IF v_id IS NULL THEN
        RETURN json_build_object('error', 'Code invalide');
    END IF;

    SELECT COUNT(*) INTO v_count
    FROM public.cvisual_photo_selections
    WHERE gallery_id = v_id;

    UPDATE public.cvisual_photo_galleries
    SET status = CASE WHEN status = 'ready' THEN 'ready' ELSE 'submitted' END,
        updated_at = now()
    WHERE id = v_id;

    RETURN json_build_object('success', true, 'count', v_count);
END;
$$;

GRANT EXECUTE ON FUNCTION public.submit_photo_selection(text) TO anon, authenticated;

ALTER TABLE public.cvisual_photo_galleries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cvisual_photo_selections ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "public_select_galleries" ON public.cvisual_photo_galleries;
CREATE POLICY "public_select_galleries" ON public.cvisual_photo_galleries
    FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "auth_all_galleries" ON public.cvisual_photo_galleries;
CREATE POLICY "auth_all_galleries" ON public.cvisual_photo_galleries
    FOR ALL TO authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "public_select_selections" ON public.cvisual_photo_selections;
CREATE POLICY "public_select_selections" ON public.cvisual_photo_selections
    FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "public_insert_selections" ON public.cvisual_photo_selections;
CREATE POLICY "public_insert_selections" ON public.cvisual_photo_selections
    FOR INSERT TO anon, authenticated WITH CHECK (true);

DROP POLICY IF EXISTS "public_delete_selections" ON public.cvisual_photo_selections;
CREATE POLICY "public_delete_selections" ON public.cvisual_photo_selections
    FOR DELETE TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "auth_all_selections" ON public.cvisual_photo_selections;
CREATE POLICY "auth_all_selections" ON public.cvisual_photo_selections
    FOR ALL TO authenticated USING (true) WITH CHECK (true);
