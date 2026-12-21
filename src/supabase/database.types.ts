export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export type Database = {
  public: {
    Tables: {
      _prisma_migrations: {
        Row: {
          applied_steps_count: number;
          checksum: string;
          finished_at: string | null;
          id: string;
          logs: string | null;
          migration_name: string;
          rolled_back_at: string | null;
          started_at: string;
        };
        ComputedFields: never;
        Insert: {
          applied_steps_count?: number;
          checksum: string;
          finished_at?: string | null;
          id: string;
          logs?: string | null;
          migration_name: string;
          rolled_back_at?: string | null;
          started_at?: string;
        };
        Update: {
          applied_steps_count?: number;
          checksum?: string;
          finished_at?: string | null;
          id?: string;
          logs?: string | null;
          migration_name?: string;
          rolled_back_at?: string | null;
          started_at?: string;
        };
        Relationships: [];
      };
      appointments: {
        Row: {
          cancellation_reason: string | null;
          cancelled_at: string | null;
          cancelled_by:
            | Database['public']['Enums']['appointment_cancelled_by']
            | null;
          commission_percent: number | null;
          created_at: string;
          duration_minutes: number;
          id: string;
          is_first_consultation: boolean | null;
          patient_id: string;
          policy_hours_full_refund: number | null;
          policy_hours_partial_refund: number | null;
          policy_partial_refund_percent: number | null;
          price: number;
          professional_id: string;
          reprogram_cause:
            | Database['public']['Enums']['appointment_reprogram_cause']
            | null;
          reprogram_deadline: string | null;
          rescheduled_at: string | null;
          scheduled_at: string;
          status: Database['public']['Enums']['appointment_status'];
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          cancellation_reason?: string | null;
          cancelled_at?: string | null;
          cancelled_by?:
            | Database['public']['Enums']['appointment_cancelled_by']
            | null;
          commission_percent?: number | null;
          created_at?: string;
          duration_minutes: number;
          id?: string;
          is_first_consultation?: boolean | null;
          patient_id: string;
          policy_hours_full_refund?: number | null;
          policy_hours_partial_refund?: number | null;
          policy_partial_refund_percent?: number | null;
          price: number;
          professional_id: string;
          reprogram_cause?:
            | Database['public']['Enums']['appointment_reprogram_cause']
            | null;
          reprogram_deadline?: string | null;
          rescheduled_at?: string | null;
          scheduled_at: string;
          status?: Database['public']['Enums']['appointment_status'];
          updated_at?: string;
        };
        Update: {
          cancellation_reason?: string | null;
          cancelled_at?: string | null;
          cancelled_by?:
            | Database['public']['Enums']['appointment_cancelled_by']
            | null;
          commission_percent?: number | null;
          created_at?: string;
          duration_minutes?: number;
          id?: string;
          is_first_consultation?: boolean | null;
          patient_id?: string;
          policy_hours_full_refund?: number | null;
          policy_hours_partial_refund?: number | null;
          policy_partial_refund_percent?: number | null;
          price?: number;
          professional_id?: string;
          reprogram_cause?:
            | Database['public']['Enums']['appointment_reprogram_cause']
            | null;
          reprogram_deadline?: string | null;
          rescheduled_at?: string | null;
          scheduled_at?: string;
          status?: Database['public']['Enums']['appointment_status'];
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'appointments_patient_id_fkey';
            columns: ['patient_id'];
            isOneToOne: false;
            referencedRelation: 'patients';
            referencedColumns: ['profile_id'];
          },
          {
            foreignKeyName: 'appointments_professional_id_fkey';
            columns: ['professional_id'];
            isOneToOne: false;
            referencedRelation: 'professionals';
            referencedColumns: ['profile_id'];
          },
        ];
      };
      audit_logs: {
        Row: {
          action: string;
          actor_id: string | null;
          created_at: string;
          id: string;
          metadata: Json | null;
          resource_id: string | null;
          resource_type: string;
        };
        ComputedFields: never;
        Insert: {
          action: string;
          actor_id?: string | null;
          created_at?: string;
          id?: string;
          metadata?: Json | null;
          resource_id?: string | null;
          resource_type: string;
        };
        Update: {
          action?: string;
          actor_id?: string | null;
          created_at?: string;
          id?: string;
          metadata?: Json | null;
          resource_id?: string | null;
          resource_type?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'audit_logs_actor_id_fkey';
            columns: ['actor_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          },
        ];
      };
      cancellation_policies: {
        Row: {
          created_at: string;
          hours_full_refund: number | null;
          hours_partial_refund: number | null;
          partial_refund_percent: number | null;
          professional_id: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          hours_full_refund?: number | null;
          hours_partial_refund?: number | null;
          partial_refund_percent?: number | null;
          professional_id: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          hours_full_refund?: number | null;
          hours_partial_refund?: number | null;
          partial_refund_percent?: number | null;
          professional_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'cancellation_policies_professional_id_fkey';
            columns: ['professional_id'];
            isOneToOne: true;
            referencedRelation: 'professionals';
            referencedColumns: ['profile_id'];
          },
        ];
      };
      chain_head_snapshots: {
        Row: {
          first_seen_at: string;
          head_hash: string;
          patient_id: string;
          sequence_number: number;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          first_seen_at?: string;
          head_hash: string;
          patient_id: string;
          sequence_number: number;
          updated_at?: string;
        };
        Update: {
          first_seen_at?: string;
          head_hash?: string;
          patient_id?: string;
          sequence_number?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'chain_head_snapshots_patient_id_fkey';
            columns: ['patient_id'];
            isOneToOne: true;
            referencedRelation: 'patients';
            referencedColumns: ['profile_id'];
          },
        ];
      };
      clinical_record_entries: {
        Row: {
          consultation_id: string | null;
          content: NonNullable<Json>;
          content_hash: string;
          corrects_entry_id: string | null;
          created_at: string;
          entry_type: Database['public']['Enums']['entry_type'];
          fhir_resource_type: string;
          id: string;
          patient_id: string;
          previous_hash: string;
          professional_id: string;
          sequence_number: number;
        };
        ComputedFields: never;
        Insert: {
          consultation_id?: string | null;
          content: NonNullable<Json>;
          content_hash: string;
          corrects_entry_id?: string | null;
          created_at: string;
          entry_type: Database['public']['Enums']['entry_type'];
          fhir_resource_type: string;
          id?: string;
          patient_id: string;
          previous_hash: string;
          professional_id: string;
          sequence_number: number;
        };
        Update: {
          consultation_id?: string | null;
          content?: NonNullable<Json>;
          content_hash?: string;
          corrects_entry_id?: string | null;
          created_at?: string;
          entry_type?: Database['public']['Enums']['entry_type'];
          fhir_resource_type?: string;
          id?: string;
          patient_id?: string;
          previous_hash?: string;
          professional_id?: string;
          sequence_number?: number;
        };
        Relationships: [
          {
            foreignKeyName: 'clinical_record_entries_consultation_id_fkey';
            columns: ['consultation_id'];
            isOneToOne: false;
            referencedRelation: 'consultations';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'clinical_record_entries_corrects_entry_id_fkey';
            columns: ['corrects_entry_id'];
            isOneToOne: false;
            referencedRelation: 'clinical_record_entries';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'clinical_record_entries_patient_id_fkey';
            columns: ['patient_id'];
            isOneToOne: false;
            referencedRelation: 'patients';
            referencedColumns: ['profile_id'];
          },
          {
            foreignKeyName: 'clinical_record_entries_professional_id_fkey';
            columns: ['professional_id'];
            isOneToOne: false;
            referencedRelation: 'professionals';
            referencedColumns: ['profile_id'];
          },
        ];
      };
      consultation_audio_chunks: {
        Row: {
          consultation_id: string;
          created_at: string;
          id: string;
          object_path: string;
          recording_id: string;
          segment_started_at: string | null;
          sequence: number;
          size_bytes: number;
          track: Database['public']['Enums']['audio_track'];
        };
        ComputedFields: never;
        Insert: {
          consultation_id: string;
          created_at?: string;
          id?: string;
          object_path: string;
          recording_id?: string;
          segment_started_at?: string | null;
          sequence: number;
          size_bytes: number;
          track: Database['public']['Enums']['audio_track'];
        };
        Update: {
          consultation_id?: string;
          created_at?: string;
          id?: string;
          object_path?: string;
          recording_id?: string;
          segment_started_at?: string | null;
          sequence?: number;
          size_bytes?: number;
          track?: Database['public']['Enums']['audio_track'];
        };
        Relationships: [
          {
            foreignKeyName: 'consultation_audio_chunks_consultation_id_fkey';
            columns: ['consultation_id'];
            isOneToOne: false;
            referencedRelation: 'consultations';
            referencedColumns: ['id'];
          },
        ];
      };
      consultation_summaries: {
        Row: {
          attempts: number;
          audio_deleted_at: string | null;
          consultation_id: string;
          created_at: string;
          generated_at: string | null;
          id: string;
          incorporated_entry_id: string | null;
          last_error: string | null;
          locked_until: string | null;
          next_attempt_at: string;
          pipeline_status: Database['public']['Enums']['summary_pipeline_status'];
          status: Database['public']['Enums']['summary_status'];
          summary_content: Json | null;
          transcript: Json | null;
          transcript_deleted_at: string | null;
          updated_at: string;
          validated_at: string | null;
          validated_by: string | null;
        };
        ComputedFields: never;
        Insert: {
          attempts?: number;
          audio_deleted_at?: string | null;
          consultation_id: string;
          created_at?: string;
          generated_at?: string | null;
          id?: string;
          incorporated_entry_id?: string | null;
          last_error?: string | null;
          locked_until?: string | null;
          next_attempt_at?: string;
          pipeline_status?: Database['public']['Enums']['summary_pipeline_status'];
          status?: Database['public']['Enums']['summary_status'];
          summary_content?: Json | null;
          transcript?: Json | null;
          transcript_deleted_at?: string | null;
          updated_at?: string;
          validated_at?: string | null;
          validated_by?: string | null;
        };
        Update: {
          attempts?: number;
          audio_deleted_at?: string | null;
          consultation_id?: string;
          created_at?: string;
          generated_at?: string | null;
          id?: string;
          incorporated_entry_id?: string | null;
          last_error?: string | null;
          locked_until?: string | null;
          next_attempt_at?: string;
          pipeline_status?: Database['public']['Enums']['summary_pipeline_status'];
          status?: Database['public']['Enums']['summary_status'];
          summary_content?: Json | null;
          transcript?: Json | null;
          transcript_deleted_at?: string | null;
          updated_at?: string;
          validated_at?: string | null;
          validated_by?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'consultation_summaries_consultation_id_fkey';
            columns: ['consultation_id'];
            isOneToOne: false;
            referencedRelation: 'consultations';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'consultation_summaries_incorporated_entry_id_fkey';
            columns: ['incorporated_entry_id'];
            isOneToOne: false;
            referencedRelation: 'clinical_record_entries';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'consultation_summaries_validated_by_fkey';
            columns: ['validated_by'];
            isOneToOne: false;
            referencedRelation: 'professionals';
            referencedColumns: ['profile_id'];
          },
        ];
      };
      consultations: {
        Row: {
          appointment_id: string;
          created_at: string;
          ended_at: string | null;
          id: string;
          patient_joined_at: string | null;
          professional_joined_at: string | null;
          professional_notes: string | null;
          started_at: string | null;
        };
        ComputedFields: never;
        Insert: {
          appointment_id: string;
          created_at?: string;
          ended_at?: string | null;
          id?: string;
          patient_joined_at?: string | null;
          professional_joined_at?: string | null;
          professional_notes?: string | null;
          started_at?: string | null;
        };
        Update: {
          appointment_id?: string;
          created_at?: string;
          ended_at?: string | null;
          id?: string;
          patient_joined_at?: string | null;
          professional_joined_at?: string | null;
          professional_notes?: string | null;
          started_at?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'consultations_appointment_id_fkey';
            columns: ['appointment_id'];
            isOneToOne: false;
            referencedRelation: 'appointments';
            referencedColumns: ['id'];
          },
        ];
      };
      conversations: {
        Row: {
          created_at: string;
          id: string;
          patient_hidden_at: string | null;
          patient_id: string;
          professional_hidden_at: string | null;
          professional_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          id?: string;
          patient_hidden_at?: string | null;
          patient_id: string;
          professional_hidden_at?: string | null;
          professional_id: string;
        };
        Update: {
          created_at?: string;
          id?: string;
          patient_hidden_at?: string | null;
          patient_id?: string;
          professional_hidden_at?: string | null;
          professional_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'conversations_patient_id_fkey';
            columns: ['patient_id'];
            isOneToOne: false;
            referencedRelation: 'patients';
            referencedColumns: ['profile_id'];
          },
          {
            foreignKeyName: 'conversations_professional_id_fkey';
            columns: ['professional_id'];
            isOneToOne: false;
            referencedRelation: 'professionals';
            referencedColumns: ['profile_id'];
          },
        ];
      };
      integrity_checks: {
        Row: {
          details: Json | null;
          id: string;
          inconsistencies_found: number;
          run_at: string;
          status: string;
        };
        ComputedFields: never;
        Insert: {
          details?: Json | null;
          id?: string;
          inconsistencies_found?: number;
          run_at?: string;
          status: string;
        };
        Update: {
          details?: Json | null;
          id?: string;
          inconsistencies_found?: number;
          run_at?: string;
          status?: string;
        };
        Relationships: [];
      };
      job_runs: {
        Row: {
          duration_ms: number | null;
          error: string | null;
          finished_at: string | null;
          id: string;
          job: string;
          result: Json | null;
          started_at: string;
          status: string;
        };
        ComputedFields: never;
        Insert: {
          duration_ms?: number | null;
          error?: string | null;
          finished_at?: string | null;
          id?: string;
          job: string;
          result?: Json | null;
          started_at?: string;
          status: string;
        };
        Update: {
          duration_ms?: number | null;
          error?: string | null;
          finished_at?: string | null;
          id?: string;
          job?: string;
          result?: Json | null;
          started_at?: string;
          status?: string;
        };
        Relationships: [];
      };
      legal_acceptances: {
        Row: {
          accepted_at: string;
          id: string;
          ip: unknown;
          profile_id: string;
          source: Database['public']['Enums']['legal_acceptance_source'];
          user_agent: string | null;
          version: string;
        };
        ComputedFields: never;
        Insert: {
          accepted_at?: string;
          id?: string;
          ip?: unknown;
          profile_id: string;
          source: Database['public']['Enums']['legal_acceptance_source'];
          user_agent?: string | null;
          version: string;
        };
        Update: {
          accepted_at?: string;
          id?: string;
          ip?: unknown;
          profile_id?: string;
          source?: Database['public']['Enums']['legal_acceptance_source'];
          user_agent?: string | null;
          version?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'legal_acceptances_profile_id_fkey';
            columns: ['profile_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          },
        ];
      };
      medipass_access_logs: {
        Row: {
          accessed_at: string;
          id: string;
          patient_id: string;
          resource_accessed: string | null;
          session_id: string;
        };
        ComputedFields: never;
        Insert: {
          accessed_at?: string;
          id?: string;
          patient_id: string;
          resource_accessed?: string | null;
          session_id: string;
        };
        Update: {
          accessed_at?: string;
          id?: string;
          patient_id?: string;
          resource_accessed?: string | null;
          session_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'medipass_access_logs_patient_id_fkey';
            columns: ['patient_id'];
            isOneToOne: false;
            referencedRelation: 'patients';
            referencedColumns: ['profile_id'];
          },
          {
            foreignKeyName: 'medipass_access_logs_session_id_fkey';
            columns: ['session_id'];
            isOneToOne: false;
            referencedRelation: 'medipass_sessions';
            referencedColumns: ['id'];
          },
        ];
      };
      medipass_codes: {
        Row: {
          code: string;
          created_at: string;
          expires_at: string;
          id: string;
          patient_id: string;
          used_at: string | null;
        };
        ComputedFields: never;
        Insert: {
          code: string;
          created_at?: string;
          expires_at: string;
          id?: string;
          patient_id: string;
          used_at?: string | null;
        };
        Update: {
          code?: string;
          created_at?: string;
          expires_at?: string;
          id?: string;
          patient_id?: string;
          used_at?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'medipass_codes_patient_id_fkey';
            columns: ['patient_id'];
            isOneToOne: false;
            referencedRelation: 'patients';
            referencedColumns: ['profile_id'];
          },
        ];
      };
      medipass_emergency_cards: {
        Row: {
          created_at: string;
          id: string;
          patient_id: string;
          revoked_at: string | null;
          token_hash: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          id?: string;
          patient_id: string;
          revoked_at?: string | null;
          token_hash: string;
        };
        Update: {
          created_at?: string;
          id?: string;
          patient_id?: string;
          revoked_at?: string | null;
          token_hash?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'medipass_emergency_cards_patient_id_fkey';
            columns: ['patient_id'];
            isOneToOne: false;
            referencedRelation: 'patients';
            referencedColumns: ['profile_id'];
          },
        ];
      };
      medipass_sessions: {
        Row: {
          closed_at: string | null;
          consultant_license: string | null;
          consultant_name: string | null;
          consultant_profile_id: string | null;
          consultant_verified: boolean;
          emergency_card_id: string | null;
          expires_at: string;
          id: string;
          medipass_code_id: string | null;
          patient_id: string;
          revoked_at: string | null;
          revoked_by: string | null;
          started_at: string;
        };
        ComputedFields: never;
        Insert: {
          closed_at?: string | null;
          consultant_license?: string | null;
          consultant_name?: string | null;
          consultant_profile_id?: string | null;
          consultant_verified?: boolean;
          emergency_card_id?: string | null;
          expires_at: string;
          id?: string;
          medipass_code_id?: string | null;
          patient_id: string;
          revoked_at?: string | null;
          revoked_by?: string | null;
          started_at?: string;
        };
        Update: {
          closed_at?: string | null;
          consultant_license?: string | null;
          consultant_name?: string | null;
          consultant_profile_id?: string | null;
          consultant_verified?: boolean;
          emergency_card_id?: string | null;
          expires_at?: string;
          id?: string;
          medipass_code_id?: string | null;
          patient_id?: string;
          revoked_at?: string | null;
          revoked_by?: string | null;
          started_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'medipass_sessions_consultant_profile_id_fkey';
            columns: ['consultant_profile_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'medipass_sessions_emergency_card_id_fkey';
            columns: ['emergency_card_id'];
            isOneToOne: false;
            referencedRelation: 'medipass_emergency_cards';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'medipass_sessions_medipass_code_id_fkey';
            columns: ['medipass_code_id'];
            isOneToOne: false;
            referencedRelation: 'medipass_codes';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'medipass_sessions_patient_id_fkey';
            columns: ['patient_id'];
            isOneToOne: false;
            referencedRelation: 'patients';
            referencedColumns: ['profile_id'];
          },
          {
            foreignKeyName: 'medipass_sessions_revoked_by_fkey';
            columns: ['revoked_by'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          },
        ];
      };
      messages: {
        Row: {
          attachment_mime: string | null;
          attachment_size: number | null;
          attachment_url: string | null;
          content: string | null;
          conversation_id: string;
          created_at: string;
          id: string;
          read_at: string | null;
          sender_id: string;
        };
        ComputedFields: never;
        Insert: {
          attachment_mime?: string | null;
          attachment_size?: number | null;
          attachment_url?: string | null;
          content?: string | null;
          conversation_id: string;
          created_at?: string;
          id?: string;
          read_at?: string | null;
          sender_id: string;
        };
        Update: {
          attachment_mime?: string | null;
          attachment_size?: number | null;
          attachment_url?: string | null;
          content?: string | null;
          conversation_id?: string;
          created_at?: string;
          id?: string;
          read_at?: string | null;
          sender_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'messages_conversation_id_fkey';
            columns: ['conversation_id'];
            isOneToOne: false;
            referencedRelation: 'conversations';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'messages_sender_id_fkey';
            columns: ['sender_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          },
        ];
      };
      notifications: {
        Row: {
          appointment_id: string | null;
          channel: Database['public']['Enums']['notification_channel'];
          created_at: string;
          id: string;
          payload: Json | null;
          read_at: string | null;
          sent_at: string | null;
          type: Database['public']['Enums']['notification_type'];
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          appointment_id?: string | null;
          channel: Database['public']['Enums']['notification_channel'];
          created_at?: string;
          id?: string;
          payload?: Json | null;
          read_at?: string | null;
          sent_at?: string | null;
          type: Database['public']['Enums']['notification_type'];
          user_id: string;
        };
        Update: {
          appointment_id?: string | null;
          channel?: Database['public']['Enums']['notification_channel'];
          created_at?: string;
          id?: string;
          payload?: Json | null;
          read_at?: string | null;
          sent_at?: string | null;
          type?: Database['public']['Enums']['notification_type'];
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'notifications_appointment_id_fkey';
            columns: ['appointment_id'];
            isOneToOne: false;
            referencedRelation: 'appointments';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'notifications_user_id_fkey';
            columns: ['user_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          },
        ];
      };
      patient_data_keys: {
        Row: {
          created_at: string;
          kid: string;
          patient_id: string;
          rotated_at: string | null;
          wrapped_dek: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          kid: string;
          patient_id: string;
          rotated_at?: string | null;
          wrapped_dek: string;
        };
        Update: {
          created_at?: string;
          kid?: string;
          patient_id?: string;
          rotated_at?: string | null;
          wrapped_dek?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'patient_data_keys_patient_id_fkey';
            columns: ['patient_id'];
            isOneToOne: true;
            referencedRelation: 'patients';
            referencedColumns: ['profile_id'];
          },
        ];
      };
      patient_documents: {
        Row: {
          document_date: string | null;
          id: string;
          mime_type: string;
          patient_id: string;
          sha256: string;
          size_bytes: number;
          source_institution: string | null;
          storage_path: string;
          title: string;
          type: Database['public']['Enums']['patient_document_type'];
          uploaded_at: string;
          withdrawn_at: string | null;
        };
        ComputedFields: never;
        Insert: {
          document_date?: string | null;
          id?: string;
          mime_type: string;
          patient_id: string;
          sha256: string;
          size_bytes: number;
          source_institution?: string | null;
          storage_path: string;
          title: string;
          type: Database['public']['Enums']['patient_document_type'];
          uploaded_at?: string;
          withdrawn_at?: string | null;
        };
        Update: {
          document_date?: string | null;
          id?: string;
          mime_type?: string;
          patient_id?: string;
          sha256?: string;
          size_bytes?: number;
          source_institution?: string | null;
          storage_path?: string;
          title?: string;
          type?: Database['public']['Enums']['patient_document_type'];
          uploaded_at?: string;
          withdrawn_at?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'patient_documents_patient_id_fkey';
            columns: ['patient_id'];
            isOneToOne: false;
            referencedRelation: 'patients';
            referencedColumns: ['profile_id'];
          },
        ];
      };
      patients: {
        Row: {
          address: string | null;
          allergies: Json | null;
          birth_date: string | null;
          blood_type: string | null;
          conditions: Json | null;
          created_at: string;
          dni: string | null;
          emergency_contact: Json | null;
          first_name: string;
          last_name: string;
          medications: Json | null;
          medipass_scope: Json | null;
          phone: string | null;
          profile_id: string;
          sex: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          address?: string | null;
          allergies?: Json | null;
          birth_date?: string | null;
          blood_type?: string | null;
          conditions?: Json | null;
          created_at?: string;
          dni?: string | null;
          emergency_contact?: Json | null;
          first_name: string;
          last_name: string;
          medications?: Json | null;
          medipass_scope?: Json | null;
          phone?: string | null;
          profile_id: string;
          sex?: string | null;
          updated_at?: string;
        };
        Update: {
          address?: string | null;
          allergies?: Json | null;
          birth_date?: string | null;
          blood_type?: string | null;
          conditions?: Json | null;
          created_at?: string;
          dni?: string | null;
          emergency_contact?: Json | null;
          first_name?: string;
          last_name?: string;
          medications?: Json | null;
          medipass_scope?: Json | null;
          phone?: string | null;
          profile_id?: string;
          sex?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'patients_profile_id_fkey';
            columns: ['profile_id'];
            isOneToOne: true;
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          },
        ];
      };
      payment_reconciliation_issues: {
        Row: {
          actual: string | null;
          detected_at: string;
          expected: string | null;
          field: string;
          id: string;
          payment_id: string;
          resolved_at: string | null;
        };
        ComputedFields: never;
        Insert: {
          actual?: string | null;
          detected_at?: string;
          expected?: string | null;
          field: string;
          id?: string;
          payment_id: string;
          resolved_at?: string | null;
        };
        Update: {
          actual?: string | null;
          detected_at?: string;
          expected?: string | null;
          field?: string;
          id?: string;
          payment_id?: string;
          resolved_at?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'payment_reconciliation_issues_payment_id_fkey';
            columns: ['payment_id'];
            isOneToOne: false;
            referencedRelation: 'payments';
            referencedColumns: ['id'];
          },
        ];
      };
      payment_webhook_events: {
        Row: {
          id: string;
          mercadopago_payment_id: string | null;
          payment_id: string | null;
          processed: boolean;
          processed_at: string | null;
          raw_payload: NonNullable<Json>;
          received_at: string;
          signature: string | null;
        };
        ComputedFields: never;
        Insert: {
          id?: string;
          mercadopago_payment_id?: string | null;
          payment_id?: string | null;
          processed?: boolean;
          processed_at?: string | null;
          raw_payload: NonNullable<Json>;
          received_at?: string;
          signature?: string | null;
        };
        Update: {
          id?: string;
          mercadopago_payment_id?: string | null;
          payment_id?: string | null;
          processed?: boolean;
          processed_at?: string | null;
          raw_payload?: NonNullable<Json>;
          received_at?: string;
          signature?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'payment_webhook_events_payment_id_fkey';
            columns: ['payment_id'];
            isOneToOne: false;
            referencedRelation: 'payments';
            referencedColumns: ['id'];
          },
        ];
      };
      payments: {
        Row: {
          amount: number;
          appointment_id: string;
          charged_back_at: string | null;
          collector_id: string | null;
          commission_amount: number | null;
          commission_percent: number | null;
          confirmed_at: string | null;
          created_at: string;
          currency: string;
          debt_recovered_amount: number | null;
          id: string;
          marketplace_fee: number | null;
          mercadopago_fee: number | null;
          mercadopago_payment_id: string | null;
          mercadopago_preference_id: string | null;
          method: string | null;
          model: Database['public']['Enums']['payment_model'];
          money_release_date: string | null;
          net_amount: number | null;
          status: Database['public']['Enums']['payment_status'];
        };
        ComputedFields: never;
        Insert: {
          amount: number;
          appointment_id: string;
          charged_back_at?: string | null;
          collector_id?: string | null;
          commission_amount?: number | null;
          commission_percent?: number | null;
          confirmed_at?: string | null;
          created_at?: string;
          currency?: string;
          debt_recovered_amount?: number | null;
          id?: string;
          marketplace_fee?: number | null;
          mercadopago_fee?: number | null;
          mercadopago_payment_id?: string | null;
          mercadopago_preference_id?: string | null;
          method?: string | null;
          model?: Database['public']['Enums']['payment_model'];
          money_release_date?: string | null;
          net_amount?: number | null;
          status?: Database['public']['Enums']['payment_status'];
        };
        Update: {
          amount?: number;
          appointment_id?: string;
          charged_back_at?: string | null;
          collector_id?: string | null;
          commission_amount?: number | null;
          commission_percent?: number | null;
          confirmed_at?: string | null;
          created_at?: string;
          currency?: string;
          debt_recovered_amount?: number | null;
          id?: string;
          marketplace_fee?: number | null;
          mercadopago_fee?: number | null;
          mercadopago_payment_id?: string | null;
          mercadopago_preference_id?: string | null;
          method?: string | null;
          model?: Database['public']['Enums']['payment_model'];
          money_release_date?: string | null;
          net_amount?: number | null;
          status?: Database['public']['Enums']['payment_status'];
        };
        Relationships: [
          {
            foreignKeyName: 'payments_appointment_id_fkey';
            columns: ['appointment_id'];
            isOneToOne: false;
            referencedRelation: 'appointments';
            referencedColumns: ['id'];
          },
        ];
      };
      platform_settings: {
        Row: {
          commission_first_percent: number;
          commission_followup_percent: number;
          debt_delist_days: number;
          debt_recovery_cap_percent: number;
          id: number;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          commission_first_percent?: number;
          commission_followup_percent?: number;
          debt_delist_days?: number;
          debt_recovery_cap_percent?: number;
          id?: number;
          updated_at?: string;
        };
        Update: {
          commission_first_percent?: number;
          commission_followup_percent?: number;
          debt_delist_days?: number;
          debt_recovery_cap_percent?: number;
          id?: number;
          updated_at?: string;
        };
        Relationships: [];
      };
      professional_debt_recoveries: {
        Row: {
          amount: number;
          created_at: string;
          debt_id: string;
          id: string;
          note: string | null;
          payment_id: string | null;
          recorded_by: string | null;
          source: Database['public']['Enums']['debt_recovery_source'];
        };
        ComputedFields: never;
        Insert: {
          amount: number;
          created_at?: string;
          debt_id: string;
          id?: string;
          note?: string | null;
          payment_id?: string | null;
          recorded_by?: string | null;
          source: Database['public']['Enums']['debt_recovery_source'];
        };
        Update: {
          amount?: number;
          created_at?: string;
          debt_id?: string;
          id?: string;
          note?: string | null;
          payment_id?: string | null;
          recorded_by?: string | null;
          source?: Database['public']['Enums']['debt_recovery_source'];
        };
        Relationships: [
          {
            foreignKeyName: 'professional_debt_recoveries_debt_id_fkey';
            columns: ['debt_id'];
            isOneToOne: false;
            referencedRelation: 'professional_debts';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'professional_debt_recoveries_payment_id_fkey';
            columns: ['payment_id'];
            isOneToOne: false;
            referencedRelation: 'payments';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'professional_debt_recoveries_recorded_by_fkey';
            columns: ['recorded_by'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          },
        ];
      };
      professional_debts: {
        Row: {
          amount: number;
          balance: number;
          created_at: string;
          delist_at: string;
          id: string;
          professional_id: string;
          refund_id: string;
          settled_at: string | null;
          status: Database['public']['Enums']['professional_debt_status'];
        };
        ComputedFields: never;
        Insert: {
          amount: number;
          balance: number;
          created_at?: string;
          delist_at: string;
          id?: string;
          professional_id: string;
          refund_id: string;
          settled_at?: string | null;
          status?: Database['public']['Enums']['professional_debt_status'];
        };
        Update: {
          amount?: number;
          balance?: number;
          created_at?: string;
          delist_at?: string;
          id?: string;
          professional_id?: string;
          refund_id?: string;
          settled_at?: string | null;
          status?: Database['public']['Enums']['professional_debt_status'];
        };
        Relationships: [
          {
            foreignKeyName: 'professional_debts_professional_id_fkey';
            columns: ['professional_id'];
            isOneToOne: false;
            referencedRelation: 'professionals';
            referencedColumns: ['profile_id'];
          },
          {
            foreignKeyName: 'professional_debts_refund_id_fkey';
            columns: ['refund_id'];
            isOneToOne: true;
            referencedRelation: 'refunds';
            referencedColumns: ['id'];
          },
        ];
      };
      professional_education: {
        Row: {
          created_at: string;
          degree: string;
          id: string;
          institution: string;
          professional_id: string;
          year: number | null;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          degree: string;
          id?: string;
          institution: string;
          professional_id: string;
          year?: number | null;
        };
        Update: {
          created_at?: string;
          degree?: string;
          id?: string;
          institution?: string;
          professional_id?: string;
          year?: number | null;
        };
        Relationships: [
          {
            foreignKeyName: 'professional_education_professional_id_fkey';
            columns: ['professional_id'];
            isOneToOne: false;
            referencedRelation: 'professionals';
            referencedColumns: ['profile_id'];
          },
        ];
      };
      professional_payment_accounts: {
        Row: {
          access_token_enc: string | null;
          created_at: string;
          holder_email_masked: string | null;
          holder_name: string | null;
          last_error: string | null;
          last_refreshed_at: string | null;
          linked_at: string | null;
          live_mode: boolean | null;
          mp_user_id: string | null;
          oauth_return_to: string | null;
          oauth_started_at: string | null;
          oauth_state_hash: string | null;
          oauth_verifier_enc: string | null;
          professional_id: string;
          public_key: string | null;
          refresh_failures: number;
          refresh_token_enc: string | null;
          status: Database['public']['Enums']['payment_account_status'];
          token_expires_at: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          access_token_enc?: string | null;
          created_at?: string;
          holder_email_masked?: string | null;
          holder_name?: string | null;
          last_error?: string | null;
          last_refreshed_at?: string | null;
          linked_at?: string | null;
          live_mode?: boolean | null;
          mp_user_id?: string | null;
          oauth_return_to?: string | null;
          oauth_started_at?: string | null;
          oauth_state_hash?: string | null;
          oauth_verifier_enc?: string | null;
          professional_id: string;
          public_key?: string | null;
          refresh_failures?: number;
          refresh_token_enc?: string | null;
          status: Database['public']['Enums']['payment_account_status'];
          token_expires_at?: string | null;
          updated_at?: string;
        };
        Update: {
          access_token_enc?: string | null;
          created_at?: string;
          holder_email_masked?: string | null;
          holder_name?: string | null;
          last_error?: string | null;
          last_refreshed_at?: string | null;
          linked_at?: string | null;
          live_mode?: boolean | null;
          mp_user_id?: string | null;
          oauth_return_to?: string | null;
          oauth_started_at?: string | null;
          oauth_state_hash?: string | null;
          oauth_verifier_enc?: string | null;
          professional_id?: string;
          public_key?: string | null;
          refresh_failures?: number;
          refresh_token_enc?: string | null;
          status?: Database['public']['Enums']['payment_account_status'];
          token_expires_at?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'professional_payment_accounts_professional_id_fkey';
            columns: ['professional_id'];
            isOneToOne: true;
            referencedRelation: 'professionals';
            referencedColumns: ['profile_id'];
          },
        ];
      };
      professional_specialties: {
        Row: {
          professional_id: string;
          specialty_id: string;
        };
        ComputedFields: never;
        Insert: {
          professional_id: string;
          specialty_id: string;
        };
        Update: {
          professional_id?: string;
          specialty_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'professional_specialties_professional_id_fkey';
            columns: ['professional_id'];
            isOneToOne: false;
            referencedRelation: 'professionals';
            referencedColumns: ['profile_id'];
          },
          {
            foreignKeyName: 'professional_specialties_specialty_id_fkey';
            columns: ['specialty_id'];
            isOneToOne: false;
            referencedRelation: 'specialties';
            referencedColumns: ['id'];
          },
        ];
      };
      professionals: {
        Row: {
          bio: string | null;
          consultation_price: number | null;
          created_at: string;
          currency: string;
          dni: string | null;
          first_name: string;
          last_name: string;
          license_jurisdiction: string | null;
          license_number: string;
          mercadopago_account_id: string | null;
          photo_url: string | null;
          profile_id: string;
          status: Database['public']['Enums']['professional_status'];
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          bio?: string | null;
          consultation_price?: number | null;
          created_at?: string;
          currency?: string;
          dni?: string | null;
          first_name: string;
          last_name: string;
          license_jurisdiction?: string | null;
          license_number: string;
          mercadopago_account_id?: string | null;
          photo_url?: string | null;
          profile_id: string;
          status?: Database['public']['Enums']['professional_status'];
          updated_at?: string;
        };
        Update: {
          bio?: string | null;
          consultation_price?: number | null;
          created_at?: string;
          currency?: string;
          dni?: string | null;
          first_name?: string;
          last_name?: string;
          license_jurisdiction?: string | null;
          license_number?: string;
          mercadopago_account_id?: string | null;
          photo_url?: string | null;
          profile_id?: string;
          status?: Database['public']['Enums']['professional_status'];
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'professionals_profile_id_fkey';
            columns: ['profile_id'];
            isOneToOne: true;
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          },
        ];
      };
      profiles: {
        Row: {
          created_at: string;
          deleted_at: string | null;
          email: string;
          email_reminders: boolean;
          id: string;
          mfa_enabled: boolean;
          role: Database['public']['Enums']['user_role'];
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          deleted_at?: string | null;
          email: string;
          email_reminders?: boolean;
          id: string;
          mfa_enabled?: boolean;
          role: Database['public']['Enums']['user_role'];
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          deleted_at?: string | null;
          email?: string;
          email_reminders?: boolean;
          id?: string;
          mfa_enabled?: boolean;
          role?: Database['public']['Enums']['user_role'];
          updated_at?: string;
        };
        Relationships: [];
      };
      push_receipts_pending: {
        Row: {
          created_at: string;
          ticket_id: string;
          token: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          ticket_id: string;
          token: string;
        };
        Update: {
          created_at?: string;
          ticket_id?: string;
          token?: string;
        };
        Relationships: [];
      };
      push_tokens: {
        Row: {
          created_at: string;
          id: string;
          platform: string | null;
          token: string;
          updated_at: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          id?: string;
          platform?: string | null;
          token: string;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          created_at?: string;
          id?: string;
          platform?: string | null;
          token?: string;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'push_tokens_user_id_fkey';
            columns: ['user_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          },
        ];
      };
      refunds: {
        Row: {
          amount: number;
          attempts: number;
          created_at: string;
          id: string;
          last_attempt_at: string | null;
          last_error: string | null;
          manual_return_note: string | null;
          manual_returned_at: string | null;
          manual_returned_by: string | null;
          mercadopago_refund_id: string | null;
          payment_id: string;
          processed_at: string | null;
          reason: string | null;
          status: Database['public']['Enums']['refund_status'];
        };
        ComputedFields: never;
        Insert: {
          amount: number;
          attempts?: number;
          created_at?: string;
          id?: string;
          last_attempt_at?: string | null;
          last_error?: string | null;
          manual_return_note?: string | null;
          manual_returned_at?: string | null;
          manual_returned_by?: string | null;
          mercadopago_refund_id?: string | null;
          payment_id: string;
          processed_at?: string | null;
          reason?: string | null;
          status?: Database['public']['Enums']['refund_status'];
        };
        Update: {
          amount?: number;
          attempts?: number;
          created_at?: string;
          id?: string;
          last_attempt_at?: string | null;
          last_error?: string | null;
          manual_return_note?: string | null;
          manual_returned_at?: string | null;
          manual_returned_by?: string | null;
          mercadopago_refund_id?: string | null;
          payment_id?: string;
          processed_at?: string | null;
          reason?: string | null;
          status?: Database['public']['Enums']['refund_status'];
        };
        Relationships: [
          {
            foreignKeyName: 'refunds_manual_returned_by_fkey';
            columns: ['manual_returned_by'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'refunds_payment_id_fkey';
            columns: ['payment_id'];
            isOneToOne: false;
            referencedRelation: 'payments';
            referencedColumns: ['id'];
          },
        ];
      };
      review_prompt_dismissals: {
        Row: {
          appointment_id: string;
          created_at: string;
          id: string;
          patient_id: string;
        };
        ComputedFields: never;
        Insert: {
          appointment_id: string;
          created_at?: string;
          id?: string;
          patient_id: string;
        };
        Update: {
          appointment_id?: string;
          created_at?: string;
          id?: string;
          patient_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'review_prompt_dismissals_appointment_id_fkey';
            columns: ['appointment_id'];
            isOneToOne: false;
            referencedRelation: 'appointments';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'review_prompt_dismissals_patient_id_fkey';
            columns: ['patient_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          },
        ];
      };
      review_responses: {
        Row: {
          content: string;
          created_at: string;
          id: string;
          professional_id: string;
          review_id: string;
        };
        ComputedFields: never;
        Insert: {
          content: string;
          created_at?: string;
          id?: string;
          professional_id: string;
          review_id: string;
        };
        Update: {
          content?: string;
          created_at?: string;
          id?: string;
          professional_id?: string;
          review_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'review_responses_professional_id_fkey';
            columns: ['professional_id'];
            isOneToOne: false;
            referencedRelation: 'professionals';
            referencedColumns: ['profile_id'];
          },
          {
            foreignKeyName: 'review_responses_review_id_fkey';
            columns: ['review_id'];
            isOneToOne: false;
            referencedRelation: 'reviews';
            referencedColumns: ['id'];
          },
        ];
      };
      reviews: {
        Row: {
          appointment_id: string;
          comment: string | null;
          created_at: string;
          id: string;
          moderated_at: string | null;
          moderation_reason: string | null;
          moderator_id: string | null;
          patient_id: string;
          professional_id: string;
          rating: number;
          status: Database['public']['Enums']['review_status'];
        };
        ComputedFields: never;
        Insert: {
          appointment_id: string;
          comment?: string | null;
          created_at?: string;
          id?: string;
          moderated_at?: string | null;
          moderation_reason?: string | null;
          moderator_id?: string | null;
          patient_id: string;
          professional_id: string;
          rating: number;
          status?: Database['public']['Enums']['review_status'];
        };
        Update: {
          appointment_id?: string;
          comment?: string | null;
          created_at?: string;
          id?: string;
          moderated_at?: string | null;
          moderation_reason?: string | null;
          moderator_id?: string | null;
          patient_id?: string;
          professional_id?: string;
          rating?: number;
          status?: Database['public']['Enums']['review_status'];
        };
        Relationships: [
          {
            foreignKeyName: 'reviews_appointment_id_fkey';
            columns: ['appointment_id'];
            isOneToOne: false;
            referencedRelation: 'appointments';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'reviews_moderator_id_fkey';
            columns: ['moderator_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'reviews_patient_id_fkey';
            columns: ['patient_id'];
            isOneToOne: false;
            referencedRelation: 'patients';
            referencedColumns: ['profile_id'];
          },
          {
            foreignKeyName: 'reviews_professional_id_fkey';
            columns: ['professional_id'];
            isOneToOne: false;
            referencedRelation: 'professionals';
            referencedColumns: ['profile_id'];
          },
        ];
      };
      schedule_blocks: {
        Row: {
          block_date: string;
          created_at: string;
          end_time: string | null;
          id: string;
          professional_id: string;
          reason: string | null;
          start_time: string | null;
        };
        ComputedFields: never;
        Insert: {
          block_date: string;
          created_at?: string;
          end_time?: string | null;
          id?: string;
          professional_id: string;
          reason?: string | null;
          start_time?: string | null;
        };
        Update: {
          block_date?: string;
          created_at?: string;
          end_time?: string | null;
          id?: string;
          professional_id?: string;
          reason?: string | null;
          start_time?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'schedule_blocks_professional_id_fkey';
            columns: ['professional_id'];
            isOneToOne: false;
            referencedRelation: 'professionals';
            referencedColumns: ['profile_id'];
          },
        ];
      };
      schedule_rules: {
        Row: {
          created_at: string;
          end_time: string;
          id: string;
          professional_id: string;
          slot_duration_minutes: number;
          start_time: string;
          updated_at: string;
          weekday: number;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          end_time: string;
          id?: string;
          professional_id: string;
          slot_duration_minutes: number;
          start_time: string;
          updated_at?: string;
          weekday: number;
        };
        Update: {
          created_at?: string;
          end_time?: string;
          id?: string;
          professional_id?: string;
          slot_duration_minutes?: number;
          start_time?: string;
          updated_at?: string;
          weekday?: number;
        };
        Relationships: [
          {
            foreignKeyName: 'schedule_rules_professional_id_fkey';
            columns: ['professional_id'];
            isOneToOne: false;
            referencedRelation: 'professionals';
            referencedColumns: ['profile_id'];
          },
        ];
      };
      specialties: {
        Row: {
          created_at: string;
          id: string;
          name: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          id?: string;
          name: string;
        };
        Update: {
          created_at?: string;
          id?: string;
          name?: string;
        };
        Relationships: [];
      };
      study_ai_drafts: {
        Row: {
          attempts: number;
          confirmed_at: string | null;
          content_deleted_at: string | null;
          created_at: string;
          discarded_at: string | null;
          document_id: string;
          draft_content: Json | null;
          extracted_text: Json | null;
          generated_at: string | null;
          id: string;
          incorporated_entry_id: string | null;
          last_error: string | null;
          locked_until: string | null;
          next_attempt_at: string;
          patient_id: string;
          pseudonymized_sha256: string | null;
          pseudonymized_text: Json | null;
          requested_by: string;
          signed_at: string | null;
          status: Database['public']['Enums']['study_draft_status'];
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          attempts?: number;
          confirmed_at?: string | null;
          content_deleted_at?: string | null;
          created_at?: string;
          discarded_at?: string | null;
          document_id: string;
          draft_content?: Json | null;
          extracted_text?: Json | null;
          generated_at?: string | null;
          id?: string;
          incorporated_entry_id?: string | null;
          last_error?: string | null;
          locked_until?: string | null;
          next_attempt_at?: string;
          patient_id: string;
          pseudonymized_sha256?: string | null;
          pseudonymized_text?: Json | null;
          requested_by: string;
          signed_at?: string | null;
          status?: Database['public']['Enums']['study_draft_status'];
          updated_at?: string;
        };
        Update: {
          attempts?: number;
          confirmed_at?: string | null;
          content_deleted_at?: string | null;
          created_at?: string;
          discarded_at?: string | null;
          document_id?: string;
          draft_content?: Json | null;
          extracted_text?: Json | null;
          generated_at?: string | null;
          id?: string;
          incorporated_entry_id?: string | null;
          last_error?: string | null;
          locked_until?: string | null;
          next_attempt_at?: string;
          patient_id?: string;
          pseudonymized_sha256?: string | null;
          pseudonymized_text?: Json | null;
          requested_by?: string;
          signed_at?: string | null;
          status?: Database['public']['Enums']['study_draft_status'];
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'study_ai_drafts_document_id_fkey';
            columns: ['document_id'];
            isOneToOne: false;
            referencedRelation: 'patient_documents';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'study_ai_drafts_incorporated_entry_id_fkey';
            columns: ['incorporated_entry_id'];
            isOneToOne: false;
            referencedRelation: 'clinical_record_entries';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'study_ai_drafts_patient_id_fkey';
            columns: ['patient_id'];
            isOneToOne: false;
            referencedRelation: 'patients';
            referencedColumns: ['profile_id'];
          },
          {
            foreignKeyName: 'study_ai_drafts_requested_by_fkey';
            columns: ['requested_by'];
            isOneToOne: false;
            referencedRelation: 'professionals';
            referencedColumns: ['profile_id'];
          },
        ];
      };
      video_sessions: {
        Row: {
          audio_recording_url: string | null;
          consultation_id: string;
          created_at: string;
          daily_room_expires_at: string | null;
          daily_room_name: string | null;
          daily_room_url: string | null;
          ended_at: string | null;
          id: string;
          started_at: string | null;
          status: Database['public']['Enums']['video_session_status'];
        };
        ComputedFields: never;
        Insert: {
          audio_recording_url?: string | null;
          consultation_id: string;
          created_at?: string;
          daily_room_expires_at?: string | null;
          daily_room_name?: string | null;
          daily_room_url?: string | null;
          ended_at?: string | null;
          id?: string;
          started_at?: string | null;
          status?: Database['public']['Enums']['video_session_status'];
        };
        Update: {
          audio_recording_url?: string | null;
          consultation_id?: string;
          created_at?: string;
          daily_room_expires_at?: string | null;
          daily_room_name?: string | null;
          daily_room_url?: string | null;
          ended_at?: string | null;
          id?: string;
          started_at?: string | null;
          status?: Database['public']['Enums']['video_session_status'];
        };
        Relationships: [
          {
            foreignKeyName: 'video_sessions_consultation_id_fkey';
            columns: ['consultation_id'];
            isOneToOne: false;
            referencedRelation: 'consultations';
            referencedColumns: ['id'];
          },
        ];
      };
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      dearmor: { Args: { '': string }; Returns: string };
      gen_random_uuid: { Args: Record<PropertyKey, never>; Returns: string };
      gen_salt: { Args: { '': string }; Returns: string };
      mfa_ok: { Args: Record<PropertyKey, never>; Returns: boolean };
      pgp_armor_headers: {
        Args: { '': string };
        Returns: Record<string, unknown>[];
      };
      show_limit: { Args: Record<PropertyKey, never>; Returns: number };
      show_trgm: { Args: { '': string }; Returns: string[] };
    };
    Enums: {
      appointment_cancelled_by: 'PACIENTE' | 'PROFESIONAL' | 'SISTEMA';
      appointment_reprogram_cause: 'AUSENCIA_PROFESIONAL' | 'FALLA_TECNICA';
      appointment_status:
        | 'RESERVADO_SIN_PAGAR'
        | 'CONFIRMADO'
        | 'CANCELADO'
        | 'COMPLETADO'
        | 'NO_ASISTIO'
        | 'LIBERADO'
        | 'A_REPROGRAMAR';
      audio_track: 'PROFESIONAL' | 'PACIENTE' | 'PACIENTE_RESPALDO';
      debt_recovery_source: 'COBRO' | 'PAGO_MANUAL';
      entry_type:
        | 'CONSULTA'
        | 'DIAGNOSTICO'
        | 'PRESCRIPCION'
        | 'ESTUDIO'
        | 'CORRECCION';
      legal_acceptance_source: 'REGISTER' | 'REACCEPT';
      notification_channel: 'IN_APP' | 'PUSH' | 'EMAIL';
      notification_type:
        | 'TURNO_RESERVADO'
        | 'RECORDATORIO_24H'
        | 'RECORDATORIO_1H'
        | 'NUEVO_MENSAJE'
        | 'PAGO_CONFIRMADO'
        | 'RESENA_MODERADA'
        | 'TURNO_CANCELADO'
        | 'TURNO_REPROGRAMADO'
        | 'MEDIPASS_ACCESO'
        | 'RESENA_PEDIDA'
        | 'PAGO_ACREDITADO'
        | 'TURNO_CANCELADO_PROFESIONAL'
        | 'REEMBOLSO_TOTAL'
        | 'PLAZO_REPROGRAMACION_POR_VENCER'
        | 'CANCELACION_CONFIRMADA'
        | 'REEMBOLSO_ACTUALIZADO'
        | 'TURNO_REEMBOLSADO'
        | 'TURNO_NO_REALIZADO'
        | 'ACTIVACION_COBRO_SPLIT'
        | 'REEMBOLSO_MANUAL'
        | 'CUENTA_MERCADOPAGO'
        | 'CUENTA_MERCADOPAGO_ADMIN'
        | 'RESUMEN_IA_LISTO'
        | 'CONTRACARGO'
        | 'CONTRACARGO_ADMIN'
        | 'RESERVA_VENCIDA';
      patient_document_type:
        | 'ESTUDIO'
        | 'EPICRISIS'
        | 'INFORME'
        | 'RECETA'
        | 'OTRO';
      payment_account_status:
        | 'PENDIENTE'
        | 'VINCULADA'
        | 'REVOCADA'
        | 'ERROR'
        | 'DESVINCULADA';
      payment_model: 'CENTRALIZADO' | 'SPLIT';
      payment_status:
        | 'PENDIENTE'
        | 'APROBADO'
        | 'RECHAZADO'
        | 'REEMBOLSADO'
        | 'CONTRACARGO';
      professional_debt_status: 'ABIERTA' | 'SALDADA';
      professional_status:
        | 'PENDIENTE_VALIDACION_MATRICULA'
        | 'VALIDADO'
        | 'RECHAZADO'
        | 'SUSPENDIDO';
      refund_status: 'PENDIENTE' | 'PROCESADO' | 'RECHAZADO';
      review_status: 'PENDIENTE_MODERACION' | 'APROBADA' | 'RECHAZADA';
      study_draft_status:
        | 'EXTRAYENDO'
        | 'PARA_CONFIRMAR'
        | 'GENERANDO'
        | 'LISTO'
        | 'ERROR'
        | 'FIRMADO'
        | 'DESCARTADO';
      summary_pipeline_status: 'EN_COLA' | 'PROCESANDO' | 'LISTO' | 'ERROR';
      summary_status: 'PENDIENTE_VALIDACION' | 'VALIDADO' | 'DESCARTADO';
      user_role: 'PACIENTE' | 'PROFESIONAL' | 'ADMINISTRADOR';
      video_session_status: 'CREADA' | 'EN_CURSO' | 'FINALIZADA';
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};

type DatabaseWithoutInternals = Omit<Database, '__InternalSupabase'>;

type DefaultSchema = DatabaseWithoutInternals[Extract<
  keyof Database,
  'public'
>];

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema['Tables'] & DefaultSchema['Views'])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables'] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Views'])
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables'] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Views'])[TableName] extends {
      Row: infer R;
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema['Tables'] &
        DefaultSchema['Views'])
    ? (DefaultSchema['Tables'] &
        DefaultSchema['Views'])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R;
      }
      ? R
      : never
    : never;

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema['Tables']
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables']
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables'][TableName] extends {
      Insert: infer I;
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema['Tables']
    ? DefaultSchema['Tables'][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I;
      }
      ? I
      : never
    : never;

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema['Tables']
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables']
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables'][TableName] extends {
      Update: infer U;
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema['Tables']
    ? DefaultSchema['Tables'][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U;
      }
      ? U
      : never
    : never;

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema['Enums']
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions['schema']]['Enums']
    : never = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions['schema']]['Enums'][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema['Enums']
    ? DefaultSchema['Enums'][DefaultSchemaEnumNameOrOptions]
    : never;

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema['CompositeTypes']
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions['schema']]['CompositeTypes']
    : never = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions['schema']]['CompositeTypes'][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema['CompositeTypes']
    ? DefaultSchema['CompositeTypes'][PublicCompositeTypeNameOrOptions]
    : never;

export const Constants = {
  public: {
    Enums: {
      appointment_cancelled_by: ['PACIENTE', 'PROFESIONAL', 'SISTEMA'],
      appointment_reprogram_cause: ['AUSENCIA_PROFESIONAL', 'FALLA_TECNICA'],
      appointment_status: [
        'RESERVADO_SIN_PAGAR',
        'CONFIRMADO',
        'CANCELADO',
        'COMPLETADO',
        'NO_ASISTIO',
        'LIBERADO',
        'A_REPROGRAMAR',
      ],
      audio_track: ['PROFESIONAL', 'PACIENTE', 'PACIENTE_RESPALDO'],
      debt_recovery_source: ['COBRO', 'PAGO_MANUAL'],
      entry_type: [
        'CONSULTA',
        'DIAGNOSTICO',
        'PRESCRIPCION',
        'ESTUDIO',
        'CORRECCION',
      ],
      legal_acceptance_source: ['REGISTER', 'REACCEPT'],
      notification_channel: ['IN_APP', 'PUSH', 'EMAIL'],
      notification_type: [
        'TURNO_RESERVADO',
        'RECORDATORIO_24H',
        'RECORDATORIO_1H',
        'NUEVO_MENSAJE',
        'PAGO_CONFIRMADO',
        'RESENA_MODERADA',
        'TURNO_CANCELADO',
        'TURNO_REPROGRAMADO',
        'MEDIPASS_ACCESO',
        'RESENA_PEDIDA',
        'PAGO_ACREDITADO',
        'TURNO_CANCELADO_PROFESIONAL',
        'REEMBOLSO_TOTAL',
        'PLAZO_REPROGRAMACION_POR_VENCER',
        'CANCELACION_CONFIRMADA',
        'REEMBOLSO_ACTUALIZADO',
        'TURNO_REEMBOLSADO',
        'TURNO_NO_REALIZADO',
        'ACTIVACION_COBRO_SPLIT',
        'REEMBOLSO_MANUAL',
        'CUENTA_MERCADOPAGO',
        'CUENTA_MERCADOPAGO_ADMIN',
        'RESUMEN_IA_LISTO',
        'CONTRACARGO',
        'CONTRACARGO_ADMIN',
        'RESERVA_VENCIDA',
      ],
      patient_document_type: [
        'ESTUDIO',
        'EPICRISIS',
        'INFORME',
        'RECETA',
        'OTRO',
      ],
      payment_account_status: [
        'PENDIENTE',
        'VINCULADA',
        'REVOCADA',
        'ERROR',
        'DESVINCULADA',
      ],
      payment_model: ['CENTRALIZADO', 'SPLIT'],
      payment_status: [
        'PENDIENTE',
        'APROBADO',
        'RECHAZADO',
        'REEMBOLSADO',
        'CONTRACARGO',
      ],
      professional_debt_status: ['ABIERTA', 'SALDADA'],
      professional_status: [
        'PENDIENTE_VALIDACION_MATRICULA',
        'VALIDADO',
        'RECHAZADO',
        'SUSPENDIDO',
      ],
      refund_status: ['PENDIENTE', 'PROCESADO', 'RECHAZADO'],
      review_status: ['PENDIENTE_MODERACION', 'APROBADA', 'RECHAZADA'],
      study_draft_status: [
        'EXTRAYENDO',
        'PARA_CONFIRMAR',
        'GENERANDO',
        'LISTO',
        'ERROR',
        'FIRMADO',
        'DESCARTADO',
      ],
      summary_pipeline_status: ['EN_COLA', 'PROCESANDO', 'LISTO', 'ERROR'],
      summary_status: ['PENDIENTE_VALIDACION', 'VALIDADO', 'DESCARTADO'],
      user_role: ['PACIENTE', 'PROFESIONAL', 'ADMINISTRADOR'],
      video_session_status: ['CREADA', 'EN_CURSO', 'FINALIZADA'],
    },
  },
} as const;
