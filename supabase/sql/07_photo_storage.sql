-- 07_photo_storage.sql
-- 24/7 Cloud Proofing & Final Delivery using Supabase Storage
-- Compressed watermarked proofs (~50 KB each) live in public bucket `photo-proofs`.
-- Unwatermarked retouched HD finals live in private bucket `photo-finals`,
-- gated by RLS so anon clients can download ONLY when gallery.download_enabled = true.

CREATE TABLE IF NOT EXISTS public.cvisual_photo_items (
    id bigserial PRIMARY KEY,
    gallery_id bigint NOT NULL REFERENCES public.cvisual_photo_galleries(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('proof', 'final')),
    filename text NOT NULL,
    storage_path text NOT NULL,
    size_bytes integer NOT NULL DEFAULT 0,
    created_at timestamptz DEFAULT now(),
    UNIQUE (gallery_id, kind, filename)
);

CREATE INDEX IF NOT EXISTS idx_cvisual_photo_items_gallery_kind
    ON public.cvisual_photo_items (gallery_id, kind);

ALTER TABLE public.cvisual_photo_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "public_select_photo_items" ON public.cvisual_photo_items;
CREATE POLICY "public_select_photo_items" ON public.cvisual_photo_items
    FOR SELECT TO anon, authenticated
    USING (
        kind = 'proof'
        OR (
            kind = 'final'
            AND EXISTS (
                SELECT 1
                FROM public.cvisual_photo_galleries g
                WHERE g.id = cvisual_photo_items.gallery_id
                  AND g.download_enabled = true
            )
        )
    );

DROP POLICY IF EXISTS "auth_all_photo_items" ON public.cvisual_photo_items;
CREATE POLICY "auth_all_photo_items" ON public.cvisual_photo_items
    FOR ALL TO authenticated
    USING (true)
    WITH CHECK (true);

-- Storage Buckets
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'photo-proofs',
    'photo-proofs',
    true,
    1048576,
    ARRAY['image/jpeg', 'image/webp', 'image/png']
)
ON CONFLICT (id) DO UPDATE
SET public = EXCLUDED.public,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'photo-finals',
    'photo-finals',
    false,
    26214400,
    ARRAY['image/jpeg', 'image/webp', 'image/png']
)
ON CONFLICT (id) DO UPDATE
SET public = EXCLUDED.public,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Storage RLS for `photo-proofs` (public read of watermarked previews, authenticated admin write/delete)
DROP POLICY IF EXISTS "proofs_public_read" ON storage.objects;
CREATE POLICY "proofs_public_read" ON storage.objects
    FOR SELECT TO anon, authenticated
    USING (bucket_id = 'photo-proofs');

DROP POLICY IF EXISTS "proofs_auth_insert" ON storage.objects;
CREATE POLICY "proofs_auth_insert" ON storage.objects
    FOR INSERT TO authenticated
    WITH CHECK (bucket_id = 'photo-proofs');

DROP POLICY IF EXISTS "proofs_auth_update" ON storage.objects;
CREATE POLICY "proofs_auth_update" ON storage.objects
    FOR UPDATE TO authenticated
    USING (bucket_id = 'photo-proofs')
    WITH CHECK (bucket_id = 'photo-proofs');

DROP POLICY IF EXISTS "proofs_auth_delete" ON storage.objects;
CREATE POLICY "proofs_auth_delete" ON storage.objects
    FOR DELETE TO authenticated
    USING (bucket_id = 'photo-proofs');

-- Storage RLS for `photo-finals` (downloadable by anon ONLY when gallery.download_enabled = true)
DROP POLICY IF EXISTS "finals_gated_read" ON storage.objects;
CREATE POLICY "finals_gated_read" ON storage.objects
    FOR SELECT TO anon, authenticated
    USING (
        bucket_id = 'photo-finals'
        AND (
            auth.role() = 'authenticated'
            OR EXISTS (
                SELECT 1
                FROM public.cvisual_photo_galleries g
                WHERE g.id::text = substring(storage.objects.name FROM '^g_([0-9]+)/')
                  AND g.download_enabled = true
            )
        )
    );

DROP POLICY IF EXISTS "finals_auth_insert" ON storage.objects;
CREATE POLICY "finals_auth_insert" ON storage.objects
    FOR INSERT TO authenticated
    WITH CHECK (bucket_id = 'photo-finals');

DROP POLICY IF EXISTS "finals_auth_update" ON storage.objects;
CREATE POLICY "finals_auth_update" ON storage.objects
    FOR UPDATE TO authenticated
    USING (bucket_id = 'photo-finals')
    WITH CHECK (bucket_id = 'photo-finals');

DROP POLICY IF EXISTS "finals_auth_delete" ON storage.objects;
CREATE POLICY "finals_auth_delete" ON storage.objects
    FOR DELETE TO authenticated
    USING (bucket_id = 'photo-finals');
